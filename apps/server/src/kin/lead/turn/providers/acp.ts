import { kinProviderFacts, ThreadId } from "@t3tools/contracts";
import { AcpSessionShaper } from "@t3tools/provider-acp/server/adapter";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as AcpErrors from "effect-acp/errors";
import type { AcpRequestHandler } from "effect-acp/protocol";
import type * as AcpSchema from "effect-acp/compat";

import { antigravityAppendsSystemPrompt } from "../../../../provider/acp/AntigravityAcpSupport.ts";
import { SESSION_REFUSAL } from "../../Audience.ts";
import { type KinSessionPlan, KinSessions } from "../session.ts";
import { shellOutsideRead, webHost } from "../shellOutsideRead.ts";
import type { KinProvider } from "./provider.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

/** T3's orchestration block ahead of the user's text; Kin's instructions take its place. */
const T3_INSTRUCTIONS =
  /^<t3_code_(?:orchestration_)?instructions>[\s\S]*?<\/t3_code_(?:orchestration_)?instructions>\n\n/;

const withInstructions = (
  prompt: ReadonlyArray<AcpSchema.ContentBlock>,
  instructions: string,
  antigravity: boolean,
): ReadonlyArray<AcpSchema.ContentBlock> =>
  prompt.map((block, index) => {
    if (block.type !== "text") return block;
    if (T3_INSTRUCTIONS.test(block.text))
      return { ...block, text: block.text.replace(T3_INSTRUCTIONS, () => instructions) };
    if (antigravity && index === prompt.length - 1 && block.text.startsWith("<runtime_info>"))
      return { ...block, text: block.text.replace(`\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`, "") };
    return block;
  });

const option = (request: AcpSchema.RequestPermissionRequest, kind: "allow" | "reject") =>
  request.options.find((each) => each.kind === `${kind}_once`) ??
  request.options.find((each) => each.kind.startsWith(kind));

type TerminalApproval = { sessionId: string; command: string; cwd: string };

/**
 * Kin answers the agent's asks and T3's own file and terminal service from the plan. ACP carries
 * no reason with a refusal, and can't take back tools an agent runs without asking.
 */
const shaped = (
  runtime: Runtime,
  plan: KinSessionPlan,
  antigravity: boolean,
  terminalCwd: string,
): Runtime => {
  let activePrompt: { approved?: TerminalApproval } | undefined;
  const consumeTerminalApproval = (request: AcpSchema.CreateTerminalRequest) => {
    const approved = activePrompt?.approved;
    if (
      approved === undefined ||
      approved.sessionId !== request.sessionId ||
      approved.command !== request.command ||
      approved.cwd !== (request.cwd ?? terminalCwd) ||
      (request.args?.length ?? 0) !== 0 ||
      (request.env?.length ?? 0) !== 0
    )
      return false;
    delete activePrompt?.approved;
    return true;
  };
  const check = (outsideRead: () => ReturnType<typeof shellOutsideRead>) =>
    plan.refusal.pipe(
      Effect.flatMap((why) => {
        if (why !== undefined) return Effect.succeed(why);
        const read = outsideRead();
        return read === undefined ? Effect.undefined : plan.webRead(read.host);
      }),
    );
  const recordDenial = (attempted: string, why: string) =>
    plan.recordRefusal?.(attempted, why) ?? Effect.void;
  const guard =
    <Request, Response>(
      method: string,
      register: (handler: AcpRequestHandler<Request, Response>) => Effect.Effect<void>,
      outsideRead?: (request: Request) => ReturnType<typeof shellOutsideRead>,
      consumeApproval?: (request: Request) => boolean,
    ) =>
    (handler: AcpRequestHandler<Request, Response>) =>
      register((request, context) =>
        check(() => outsideRead?.(request)).pipe(
          Effect.flatMap((why) =>
            why === undefined || (why === SESSION_REFUSAL.outside && consumeApproval?.(request))
              ? handler(request, context)
              : recordDenial(method, why).pipe(
                  Effect.andThen(
                    Effect.fail(AcpErrors.AcpRequestError.invalidRequest(why, { method })),
                  ),
                ),
          ),
        ),
      );
  const instructions = plan.instructions?.text;
  const promptInstructions =
    instructions === undefined
      ? undefined
      : antigravity
        ? runtime
            .initialize()
            .pipe(
              Effect.map((result) =>
                antigravityAppendsSystemPrompt(result) ? "" : `${instructions}\n\n`,
              ),
            )
        : Effect.succeed(`${instructions}\n\n`);
  return {
    ...runtime,
    prompt: (payload, options) =>
      Effect.suspend(() => {
        const current: NonNullable<typeof activePrompt> = {};
        activePrompt = current;
        const send =
          promptInstructions === undefined
            ? runtime.prompt(payload, options)
            : promptInstructions.pipe(
                Effect.flatMap((text) =>
                  runtime.prompt(
                    { ...payload, prompt: withInstructions(payload.prompt, text, antigravity) },
                    options,
                  ),
                ),
              );
        return send.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (activePrompt === current) activePrompt = undefined;
            }),
          ),
        );
      }),
    // Kin decides every ask itself, as on every provider; no one is shown one.
    handleRequestPermission: () =>
      runtime.handleRequestPermission((request) => {
        const current = activePrompt;
        const allow = option(request, "allow");
        const { subject, toolCall, sessionId } = request;
        const input = Predicate.isObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
        const command = subject?.type === "command" ? subject.command : input?.command;
        const cwd = subject?.type === "command" ? subject.cwd : input?.cwd;
        const shellRead =
          allow !== undefined && typeof command === "string"
            ? shellOutsideRead(command)
            : undefined;
        return check(() =>
          allow === undefined
            ? undefined
            : (shellRead ??
              (toolCall.kind === "fetch" ? { host: webHost(input?.url) } : undefined)),
        ).pipe(
          Effect.tap((why) =>
            why === undefined ? Effect.void : recordDenial("session/request_permission", why),
          ),
          Effect.map((why) => {
            const chosen = why === undefined ? allow : option(request, "reject");
            if (
              why === undefined &&
              shellRead !== undefined &&
              typeof command === "string" &&
              current !== undefined &&
              current === activePrompt &&
              (cwd == null || typeof cwd === "string") &&
              (input?.args === undefined ||
                (Array.isArray(input.args) && input.args.length === 0)) &&
              (input?.env === undefined || (Array.isArray(input.env) && input.env.length === 0))
            ) {
              current.approved = { sessionId, command, cwd: cwd ?? terminalCwd };
            }
            return {
              outcome:
                chosen === undefined
                  ? { outcome: "cancelled" as const }
                  : { outcome: "selected" as const, optionId: chosen.optionId },
            };
          }),
        );
      }),
    handleReadTextFile: guard("fs/read_text_file", runtime.handleReadTextFile),
    handleWriteTextFile: guard("fs/write_text_file", runtime.handleWriteTextFile),
    handleCreateTerminal: guard(
      "terminal/create",
      runtime.handleCreateTerminal,
      (request) => {
        const args = request.args ?? [];
        const env = request.env ?? [];
        const argvRead = shellOutsideRead([
          ...env.map(({ name, value }) => `${name}=${value}`),
          request.command,
          ...args,
        ]);
        if (argvRead !== undefined || args.length !== 0) return argvRead;
        const assignments = env
          .filter(({ name }) => /^[a-z_][a-z0-9_]*$/i.test(name))
          .map(({ name, value }) => `${name}='${value.replaceAll("'", "'\\''")}'`);
        return shellOutsideRead([...assignments, request.command].join(" "));
      },
      consumeTerminalApproval,
    ),
  };
};

type Shaper = (typeof AcpSessionShaper)["Service"];

/** `AcpSessionShaper` is a reference with a default, so a layer never lists it as provided. */
const install = <E, R>(base: Layer.Layer<never, E, R>) =>
  Layer.effect(
    AcpSessionShaper,
    Effect.gen(function* () {
      const before = yield* AcpSessionShaper;
      const sessions = yield* KinSessions;
      if (!sessions.enabled) return before;
      const environment = yield* HostProcess.Environment;
      const cwd = yield* HostProcess.WorkingDirectory;
      return (inner, driver): ReturnType<Shaper> => {
        const make = before(inner, driver);
        const isAntigravity = driver === "antigravity";
        return (input) =>
          Effect.gen(function* () {
            const thread = yield* AgentScopeThreadId;
            const plan =
              thread === undefined
                ? undefined
                : yield* sessions
                    .plan({
                      threadId: ThreadId.make(thread),
                      cwd: input.cwd,
                      driver: kinProviderFacts(driver)?.driver ?? "acpRegistry",
                      path: input.processEnvironment?.PATH ?? environment.PATH,
                      // ACP lists every MCP tool up front: there is no search to find one by.
                      toolLookup: false,
                    })
                    .pipe(
                      Effect.mapError((cause) =>
                        AcpErrors.AcpRequestError.invalidRequest(cause.message, {
                          method: "session/new",
                        }),
                      ),
                    );
            if (plan === undefined || plan.seat === "dream") return yield* make(input);
            const confined = plan.seat === "confined";
            const runtime = yield* make({
              ...input,
              ...(isAntigravity && plan.instructions !== undefined
                ? { sessionSystemPromptAppend: plan.instructions.text }
                : {}),
              processEnvironment: {
                ...input.processEnvironment,
                ...(plan.shell === undefined
                  ? {}
                  : {
                      PATH: plan.shell.path,
                      ...(plan.shell.agentName === undefined
                        ? {}
                        : { KIN_AGENT_NAME: plan.shell.agentName }),
                    }),
              },
              clientCapabilities: confined
                ? {
                    ...input.clientCapabilities,
                    fs: { readTextFile: false, writeTextFile: false },
                    terminal: false,
                  }
                : input.clientCapabilities,
            });
            return shaped(runtime, plan, isAntigravity, input.runtimePolicy.cwd ?? cwd);
          });
      };
    }),
  ).pipe(Layer.provide(Layer.merge(base, KinSessions.layer)));

/** ACP agents bring their own tools; Kin reaches only what they ask for and what T3 serves them. */
export const acp = {
  driver: "acpRegistry",
  lookup: "none",
  turnContextBeside: false,
  instructionPlacement: "system",
  capabilities: {},
  install,
} satisfies KinProvider<never>;

// The ACP shaper is already installed by the registry descriptor.
export const antigravity = {
  ...acp,
  driver: "antigravity",
  install: (base) => base,
} satisfies KinProvider<never>;
