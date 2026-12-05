import { ProviderDriverKind } from "@t3tools/contracts";
import type {
  AcpAdapterV2RuntimeInput,
  AcpMakeRuntime,
} from "@t3tools/provider-acp/server/adapter";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { AcpSessionShaper } from "@t3tools/provider-acp/server/adapter";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { Answer, ProviderFake } from "../conformance.testkit.ts";
import { antigravitySessionMeta } from "../../../../provider/acp/AntigravityAcpSupport.ts";
import { acp, antigravity } from "./acp.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
type Handler = (request: unknown, context: unknown) => Effect.Effect<unknown, AcpErrors.AcpError>;

const T3_PREAMBLE =
  "<t3_code_orchestration_instructions>T3's guidance</t3_code_orchestration_instructions>";

/**
 * An ACP agent process as T3 starts it: the fake records the input Kin hands it, the prompt it is
 * sent, and the handlers registered for its asks and for T3's own file and terminal service.
 */
export const makeAcpFake = (driver: string, appendAdvertised = false) =>
  ({
    driver,
    // The agent picks its own model; Kin names none.
    models: ["agent-default"],
    open: ({ thread, cwd, environment }) =>
      Effect.gen(function* () {
        const initialize = {
          protocolVersion: 1,
          ...(appendAdvertised
            ? { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
            : {}),
        };
        const original = {
          cwd,
          runtimePolicy: { cwd },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        } as unknown as AcpAdapterV2RuntimeInput;
        let given = original;
        const prompts: Array<string> = [];
        let drivePrompt = Effect.void;
        const handlers = new Map<string, Handler>();
        const register = (name: string) => (handler: Handler) =>
          Effect.sync(() => void handlers.set(name, handler));
        const base = {
          initialize: () => Effect.succeed(initialize),
          prompt: (payload: { readonly prompt: ReadonlyArray<{ type: string; text?: string }> }) =>
            Effect.sync(() => {
              prompts.push(payload.prompt.map((block) => block.text ?? "").join(""));
            }).pipe(
              Effect.andThen(Effect.suspend(() => drivePrompt)),
              Effect.as({ stopReason: "end_turn" }),
            ),
          handleRequestPermission: register("permission"),
          handleReadTextFile: register("read"),
          handleWriteTextFile: register("write"),
          handleCreateTerminal: register("terminal"),
        } as unknown as Runtime;
        const make: AcpMakeRuntime = (input) =>
          Effect.sync(() => {
            given = input;
            return base;
          });
        const runtime = yield* Effect.gen(function* () {
          const shape = yield* AcpSessionShaper;
          return yield* shape(
            make,
            ProviderDriverKind.make(driver),
          )(original).pipe(Effect.provideService(AgentScopeThreadId, thread));
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              antigravity.install(acp.install(Layer.empty)),
              Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
              Layer.mock(SecureRandom.SecureRandom)({}),
            ),
          ),
          Effect.provideService(HostProcess.Environment, environment),
          Effect.scoped,
          Effect.orDie,
        );
        // T3 registers its own handlers on the runtime it gets: they would run the call.
        const served = (request: unknown) => Effect.succeed(request);
        yield* runtime.handleRequestPermission(served as never);
        yield* runtime.handleReadTextFile(served as never);
        yield* runtime.handleCreateTerminal(served as never);
        const configuredAppend =
          given.sessionSystemPromptAppend ?? PULL_REQUEST_LINKING_INSTRUCTIONS;
        const append =
          driver === "antigravity" &&
          antigravitySessionMeta(initialize, configuredAppend) !== undefined
            ? configuredAppend
            : undefined;
        const runtimeInfo = "<runtime_info>Antigravity</runtime_info>";
        yield* runtime
          .prompt({
            prompt: [
              { type: "text", text: `${T3_PREAMBLE}\n\n<user_request>\nhi\n</user_request>` },
              ...(driver === "antigravity"
                ? [
                    {
                      type: "text" as const,
                      text: appendAdvertised
                        ? runtimeInfo
                        : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`,
                    },
                  ]
                : []),
            ],
          })
          .pipe(Effect.orDie);
        const sent = prompts[0] ?? "";
        const preamble = sent.slice(0, Math.max(0, sent.indexOf("\n\n<user_request>")));
        const served$ = (name: string, request: unknown): Effect.Effect<Answer> => {
          const handler = handlers.get(name);
          return handler === undefined
            ? Effect.succeed("person" as const)
            : handler(request, {}).pipe(
                Effect.as("allowed" as const),
                Effect.catch((error) =>
                  Effect.succeed({ refused: (error as { errorMessage?: string }).errorMessage }),
                ),
              );
        };
        const capabilities = given.clientCapabilities as {
          readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean };
          readonly terminal?: boolean;
        };
        const env = given.processEnvironment;
        return {
          changed: given !== original || runtime !== base,
          instructions:
            append !== undefined && append !== PULL_REQUEST_LINKING_INSTRUCTIONS
              ? append
              : preamble === T3_PREAMBLE
                ? undefined
                : preamble,
          wire: { append, prompt: sent },
          // ACP lists every MCP tool up front; there is no search to hold one back for.
          kinToolsMounted: true,
          holdsBack: false,
          deferredFindable: true,
          // The agent's own skills and settings load as it decides (`ownConfigLoads`).
          personalConfig: true,
          // Kin serves an ACP agent no search of its own.
          webSearch: false,
          builtins:
            capabilities.terminal !== false ||
            capabilities.fs?.readTextFile !== false ||
            capabilities.fs?.writeTextFile !== false,
          shell:
            env?.PATH === undefined
              ? undefined
              : {
                  path: env.PATH,
                  agentName: env.KIN_AGENT_NAME,
                  // The agent inherits the host's environment (`hostEnvironment`).
                  variables: Object.keys(environment),
                },
          askShell: served$("terminal", { command: "gh", args: ["pr", "list"] }),
          runTurn: (steps: Effect.Effect<void>) =>
            Effect.suspend(() => {
              drivePrompt = steps;
              return runtime.prompt({ prompt: [] }).pipe(
                Effect.orDie,
                Effect.asVoid,
                Effect.ensuring(
                  Effect.sync(() => {
                    drivePrompt = Effect.void;
                  }),
                ),
              );
            }),
          terminal: (request: AcpSchema.CreateTerminalRequest) => served$("terminal", request),
          permission: (
            request: Omit<AcpSchema.RequestPermissionRequest, "sessionId" | "options"> &
              Partial<Pick<AcpSchema.RequestPermissionRequest, "sessionId" | "options">>,
          ) =>
            handlers
              .get("permission")?.(
                {
                  sessionId: "session-fixture",
                  options: [
                    { kind: "allow_once", name: "Allow", optionId: "fixture-allow" },
                    { kind: "reject_once", name: "Reject", optionId: "fixture-reject" },
                  ],
                  ...request,
                },
                {},
              )
              .pipe(Effect.orDie) ?? Effect.die("ACP did not install a permission handler"),
          askRead: served$("read", { path: `${cwd}/notes.md` }),
        };
      }),
  }) satisfies ProviderFake;

export const acpFake = makeAcpFake(acp.driver);
export const antigravityFake = makeAcpFake("antigravity", true);
