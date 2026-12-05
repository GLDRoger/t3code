// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalJsonInEffect:off - The fixture drives the stdio agent in process without opening sockets.
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import {
  KinAgentId,
  KinPersonId,
  NodeId,
  ProviderInstanceId,
  ThreadId,
  type KinChatId,
  type OrchestratorMcpDelegateTaskResult,
} from "@t3tools/contracts";
import { type Tool, Toolkit } from "effect/ai";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";
import { unixPathAddress } from "effect/net/NetAddress";
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import type * as AcpSchema from "effect-acp/compat";
import { createScriptAgent } from "../../../../../../scripts/kin-verify/script-agent.ts";
import { ServerConfig, layerTest } from "../../../config.ts";
import { McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import * as McpSessions from "../../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorMcpService } from "../../../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../../../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../../../mcp/toolkits/orchestrator/tools.ts";
import { layerTest as settings } from "../../../serverSettings.ts";
import { layer as attachmentStore } from "../../chat/KinAttachmentStore.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import { KinChatService } from "../../chat/KinChatServiceKey.ts";
import { KinChatRepository } from "../../chat/KinChatRepository.ts";
import { KinIdentity } from "../../chat/KinIdentity.ts";
import { environment } from "../../chat/TaskCard.testkit.ts";
import { authorityLayer, startAgentWakeup } from "../../chat/WakeupAuthority.testkit.ts";
import * as Connections from "../../connections/mcp.ts";
import { fileStore, makeFakeMail } from "../../connections/FakeMail.ts";
import * as Kin from "../../layer.ts";
import * as KinMcp from "../../mcp/layer.ts";
import { registerToolkit } from "../../mcp/registerToolkit.ts";
import { KinSalesToolkit } from "../../sales/mcp.ts";
import { webPage } from "../../sales/read.ts";
import { KinWebPages } from "../../sales/webPage.ts";
import { KinBillToolkit } from "../../work/mcp/billTools.ts";
import { handlers as billHandlers } from "../../work/mcp/billHandlers.ts";
import * as Handoff from "../Handoff.ts";
import { LeadMemory } from "../LeadMemory.ts";
import { handlers as leadHandlers } from "../mcp/handlers.ts";
import { KinLeadToolkit } from "../mcp/tools.ts";
import { acpFake } from "./providers/acp.testkit.ts";

export const mailbox = "rhea@tidewater.example";
export const supplierPage = "https://freight.example/prices";
export const pickup = "Pickup changes to Friday.";
const at = "2026-11-27T12:00:00.000Z";
const instanceId = ProviderInstanceId.make("journey-script");
const host = Layer.effect(
  ServerConfig,
  Effect.map(ServerConfig, (config) => ({ ...config, devUrl: new URL("http://localhost:5173") })),
).pipe(Layer.provide(layerTest(process.cwd(), { prefix: "kin-everyday-" })));
export const journeyLayer = Kin.layer.pipe(
  Layer.provideMerge(attachmentStore.pipe(Layer.provide(DocumentText.layer))),
  Layer.provideMerge(host),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        KIN_ENABLED: true,
        KIN_DEV_FAKE_MAIL: `google:${mailbox}`,
      }),
    ),
  ),
  Layer.provideMerge(environment),
  Layer.provideMerge(authorityLayer),
  Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  Layer.provideMerge(settings()),
);

const webTools = Toolkit.make(KinSalesToolkit.tools.web_page);
const webHandlers = McpToolAccess.toLayer(webTools, {
  web_page: McpToolAccess.reads((input) =>
    McpInvocationContext.pipe(
      Effect.flatMap((caller) => webPage(caller, input)),
      Effect.catchTags({
        SqlError: Effect.die,
        PersistenceSqlError: Effect.die,
        PersistenceDecodeError: Effect.die,
      }),
    ),
  ),
});
const pages = Layer.succeed(KinWebPages, {
  read: (url) =>
    Effect.sync(() => {
      assert.strictEqual(url, supplierPage);
      return { url, title: "Tidewater Freight prices", text: pickup, links: [], cut: false };
    }),
});

const selected = <Tools extends Record<string, Tool.Any>, All extends Tools>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<All>,
) =>
  // Every selected tool is from the registered toolkit. Registration only reads those handlers.
  registerToolkit(toolkit, handlers as unknown as McpToolAccess.HandlersLayer<Tools>);

const registrations = Layer.mergeAll(
  registerToolkit(webTools, webHandlers),
  selected(
    Toolkit.make(
      KinLeadToolkit.tools.kin_ask,
      KinLeadToolkit.tools.kin_hand_off,
      KinLeadToolkit.tools.kin_schedule,
      KinLeadToolkit.tools.memory_write,
    ),
    leadHandlers,
  ),
  selected(Toolkit.make(KinBillToolkit.tools.bills_add), billHandlers),
  selected(
    Toolkit.make(
      OrchestratorToolkit.tools.delegate_task,
      OrchestratorToolkit.tools.task_status,
      OrchestratorToolkit.tools.task_cancel,
    ),
    OrchestratorHandlers.layer,
  ),
  Connections.registration,
);

const taskId = NodeId.make("node:build-dispatch-labels");
const tasks = () => {
  let state: OrchestratorMcpDelegateTaskResult["status"] | "absent" = "absent";
  const snapshot = (status: OrchestratorMcpDelegateTaskResult["status"]) => ({
    taskId,
    status,
    childThreadId: ThreadId.make("fixture-build"),
    childRunId: null,
    childNodeId: NodeId.make("node:build"),
    workState: "working" as const,
    hasPendingChildRuns: false,
    latestTerminalRunId: null,
    latestTerminalStatus: null,
    latestTerminalSummary: null,
    latestTerminalResultContextTransferId: null,
    providerInstanceId: instanceId,
    model: null,
    summary: null,
    resultContextTransferId: null,
    hasPendingQuestion: false,
    pendingApproval: null,
    waitTimedOut: false,
  });
  return {
    status: () => state,
    layer: Layer.mock(OrchestratorMcpService)({
      delegateTask: () =>
        Effect.sync(() => {
          state = "running";
          return snapshot(state);
        }),
      taskStatus: (_caller, id) =>
        Effect.sync(() => {
          assert.strictEqual(id, taskId);
          if (state === "absent") throw new Error("The fixture build did not start");
          return snapshot(state);
        }),
      cancelTask: (_caller, { taskId: id }) =>
        Effect.sync(() => {
          assert.strictEqual(id, taskId);
          state = "cancelled";
          return { taskId, status: "cancelled" };
        }),
    }),
  };
};

export type Call = { readonly name: string; readonly arguments?: Record<string, unknown> };
type Result = {
  readonly name: string;
  readonly error?: string;
  readonly response?: {
    readonly exitCode?: number | null;
    readonly output?: string;
    readonly text?: string;
    readonly error?: { readonly code: number; readonly message: string };
    readonly result?: { readonly isError?: boolean; readonly structuredContent?: unknown };
  };
};

export const company = Effect.fn("test.journeyCompany")(function* () {
  const kin = yield* Kin.KinServer;
  const services = Option.getOrThrow(kin.services);
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig;
  const identity = Context.get(services, KinIdentity);
  const chat = Context.get(services, KinChatService);
  const repo = Context.get(services, KinChatRepository);
  const rhea = identity.owner;
  const { orgId } = rhea;
  const mail = makeFakeMail(fileStore(NodePath.join(config.stateDir, "kin-fake-mail.json")));
  yield* sql`UPDATE kin_orgs SET name = 'Tidewater Freight' WHERE org_id = ${orgId}`;
  yield* sql`UPDATE kin_people SET display_name = 'Rhea' WHERE person_id = ${rhea.personId}`;
  const person = Effect.fnUntraced(function* (name: string, access: "member" | "co_owner") {
    const handle = name.toLowerCase();
    const personId = KinPersonId.make(handle);
    yield* repo.insertPerson({
      orgId,
      personId,
      handle,
      displayName: name,
      githubLogin: null,
      createdAt: at,
    });
    yield* sql`UPDATE kin_people SET access = ${access} WHERE org_id = ${orgId} AND person_id = ${personId}`;
    return { _tag: "person" as const, orgId, personId };
  });
  const meera = yield* person("Meera", "co_owner");
  const zoya = yield* person("Zoya", "member");
  yield* person("Arjun", "member");
  const agent = Effect.fnUntraced(function* (name: string, domain: string, shared = false) {
    const agentId = KinAgentId.make(domain);
    const threadId = ThreadId.make(`${shared ? "kin-shared" : "kin"}:${domain}`);
    yield* repo.insertAgent({
      orgId,
      agentId,
      ownerPersonId: rhea.personId,
      displayName: name,
      role: "lead",
      createdAt: at,
    });
    const direct = yield* chat.createDirect(rhea, { orgId, agentId });
    yield* sql`INSERT INTO kin_leads (org_id, agent_id, name, level, level_since, thread_id,
      models_json, worker_projects_json, owner_chat_id, domain)
      VALUES (${orgId}, ${agentId}, ${name}, 'L1', 0, ${threadId}, '{}', '[]', ${direct.chatId}, ${domain})`;
    yield* identity.registerAgentThread({ orgId, agentId, threadId });
    return { orgId, agentId, threadId, chatId: direct.chatId };
  });
  const build = tasks();
  const registry = yield* Layer.build(
    KinMcp.registry(McpSessions.layer).pipe(
      Layer.provide(Layer.mock(HttpServer.HttpServer)({ address: unixPathAddress("in-process") })),
    ),
  );
  const mcp = Context.get(registry, McpSessions.McpSessionRegistry);
  const http = yield* HttpRouter.toHttpEffect(
    KinMcp.endpoint(registrations).pipe(
      Layer.provide(Layer.succeedContext(registry)),
      Layer.provide(Handoff.layer),
      Layer.provide(pages),
      Layer.provide(
        Layer.mock(ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed({ ...liveThreadShell(id), providerInstanceId: instanceId }),
        }),
      ),
      Layer.provide(build.layer),
      // The two tested calls are refused at the policy boundary before memory or schedules run.
      Layer.provide(Layer.mock(LeadMemory)({})),
      Layer.provide(Layer.succeedContext(services)),
    ),
  );
  const cwd = NodePath.join(config.stateDir, "kin", "journeys");
  const turns = NodePath.join(cwd, "turns");
  yield* fs.makeDirectory(turns, { recursive: true });
  let sequence = 0;
  let taps = 0;
  const ask = Effect.fnUntraced(function* (
    lead: Effect.Success<ReturnType<typeof agent>>,
    body: string,
    who = rhea,
    chatId: KinChatId = lead.chatId,
  ) {
    const message = yield* chat.send(who, {
      chatId,
      body,
      clientMessageId: `request-${++sequence}`,
    });
    return yield* startAgentWakeup({ ...lead, message });
  });
  const play = Effect.fnUntraced(function* (threadId: ThreadId, calls: ReadonlyArray<Call>) {
    const id = `journey-${++sequence}`;
    yield* fs.writeFileString(NodePath.join(turns, `${id}.json`), JSON.stringify({ calls }));
    const credential = yield* mcp.issue({ threadId, providerInstanceId: instanceId });
    const acp = yield* acpFake.open({
      thread: threadId,
      cwd,
      model: acpFake.models[0] ?? "",
      environment: {},
    });
    const context = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(context);
    const handler = HttpEffect.toWebHandlerWith<
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >(context)(http);
    const fetcher: typeof fetch = async (url, init) => {
      assert.strictEqual(url, credential.config.endpoint);
      return handler(new Request(url, init));
    };
    const results = yield* Effect.promise(async () => {
      type Message = Parameters<Parameters<typeof createScriptAgent>[0]>[0];
      const responses = new Map<number, (result: Message) => void>();
      const receive = createScriptAgent(
        (message) => {
          if (message.method === "session/request_permission") {
            const params = message.params as unknown as AcpSchema.RequestPermissionRequest;
            void run(acp.permission(params)).then(
              (result) => receive({ id: message.id!, result }),
              (error: unknown) =>
                receive({ id: message.id!, error: { code: -32603, message: String(error) } }),
            );
          } else if (typeof message.id === "number") responses.get(message.id)?.(message);
        },
        cwd,
        fetcher,
      );
      const request = async (id: number, method: string, params: Record<string, unknown>) => {
        const response = await new Promise<Message>((resolve) => {
          responses.set(id, resolve);
          receive({ id, method, params });
        });
        responses.delete(id);
        assert.isUndefined(response.error);
        return response.result;
      };
      const { sessionId } = (await request(1, "session/new", {
        cwd,
        mcpServers: [
          {
            url: credential.config.endpoint,
            headers: [{ name: "authorization", value: credential.config.authorizationHeader }],
          },
        ],
      })) as { sessionId: string };
      return request(2, "session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: `[kv:${id}]` }],
      });
    });
    assert.deepStrictEqual(results, { stopReason: "end_turn" });
    const { results: steps } = JSON.parse(
      yield* fs.readFileString(NodePath.join(turns, `${id}.result.json`)),
    ) as { results: ReadonlyArray<Result> };
    assert.deepStrictEqual(
      steps.map((step) => step.name),
      calls.map((call) => call.name),
      JSON.stringify(steps),
    );
    return steps;
  });
  const tap = Effect.fnUntraced(function* <A, E, R>(act: Effect.Effect<A, E, R>) {
    const answered = yield* act;
    taps++;
    return answered;
  });
  return {
    rhea,
    meera,
    zoya,
    orgId,
    services,
    repo,
    chat,
    mail,
    fs,
    cwd,
    sql,
    agent,
    ask,
    play,
    tap,
    taps: () => taps,
    buildStatus: build.status,
    attachmentsDir: config.attachmentsDir,
  };
});
