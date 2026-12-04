import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AcceptedUnadvertisedArguments, AdvertisedDescriptions } from "./advertisedJsonSchema.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.t3_thread_list,
    OrchestratorToolkit.tools.t3_thread_read,
    OrchestratorToolkit.tools.t3_thread_wait,
    ProjectToolkit.tools.t3_project_list,
    ProjectToolkit.tools.t3_project_update,
    ThreadToolkit.tools.t3_queue,
    PreviewControlsToolkit.tools.t3_preview_list,
    ProjectToolkit.tools.t3_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      t3_thread_list: record,
      t3_thread_read: record,
      t3_thread_wait: record,
      t3_project_list: record,
      t3_project_update: record,
      t3_queue: record,
      t3_preview_list: record,
      t3_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect("lists every Kin argument but validates bounds not sent to the model", () => {
  const parameters = Schema.Struct({
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
    rows: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2), Schema.isLessThanOrEqualTo(8)),
    bare: Schema.String.annotate({ description: "Bare." }),
    due: Schema.optional(Schema.NullOr(Schema.String).annotate({ description: "Due date." })),
  });
  const tools = Toolkit.make(
    Tool.make("probe", {
      parameters,
      success: parameters,
    }).annotate(AdvertisedDescriptions, [{ path: [], keys: ["text", "rows", "count", "due"] }]),
  );
  const registration = McpHttpServer.toolkitRegistration(
    tools,
    McpToolAccess.toLayer(tools, { probe: McpToolAccess.reads(Effect.succeed) }),
    { kin: true },
  ).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer));
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools[0]?.tool.inputSchema.properties?.bare).toEqual({ type: "string" });
    const good = { text: "one", rows: ["a"], count: 2, bare: "kept", due: null };
    const call = (params: Record<string, unknown>) => callTool("probe", { ...good, ...params });
    expect(yield* call({})).toMatchObject({ isError: false, structuredContent: good });
    const unknown = yield* Effect.flip(call({ typo: 1 }));
    expect(unknown).toBeInstanceOf(McpSchema.InvalidParams);
    expect(unknown.message).toContain(
      'Unknown argument "typo". Accepted arguments: text, rows, count, bare, due.',
    );
    for (const bad of [
      { bare: 1 },
      { text: "" },
      { text: "x".repeat(301) },
      { rows: [] },
      { rows: ["a", "b", "c"] },
      { count: 1 },
      { count: 9 },
    ]) {
      const refused = yield* Effect.flip(call(bad));
      expect(refused, JSON.stringify(bad)).toBeInstanceOf(McpSchema.InvalidParams);
      expect(refused.message).not.toContain("Unknown argument");
    }
  }).pipe(Effect.provide(registration));
});

it.effect("lists only advertised arguments while decoding accepted legacy keys", () => {
  const parameters = Schema.Struct({
    legacy: Schema.optional(Schema.String),
    records: Schema.Array(
      Schema.Struct({ title: Schema.String, legacy: Schema.optional(Schema.Int) }),
    ),
  });
  const tools = Toolkit.make(
    Tool.make("probe", { parameters, success: parameters }).annotate(
      AcceptedUnadvertisedArguments,
      ["legacy", "records[].legacy"],
    ),
  );
  const registration = McpHttpServer.toolkitRegistration(
    tools,
    McpToolAccess.toLayer(tools, { probe: McpToolAccess.reads(Effect.succeed) }),
    { kin: true },
  ).pipe(Layer.provideMerge(McpHttpServer.layerInProcessMcpServer));
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools).toMatchObject([{ tool: { name: "probe" } }]);
    expect(server.tools[0]?.tool.inputSchema.properties).toEqual({
      records: {
        type: "array",
        items: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      },
    });

    const legacyArgs = { legacy: "old", records: [{ title: "Tidewater Freight", legacy: 2 }] };
    const currentArgs = { records: [{ title: "Tidewater Freight" }] };
    expect(yield* callTool("probe", legacyArgs)).toMatchObject({ structuredContent: legacyArgs });
    expect(yield* callTool("probe", currentArgs)).toMatchObject({ structuredContent: currentArgs });
    const badValue = yield* Effect.flip(callTool("probe", { ...legacyArgs, legacy: 1 }));
    expect(badValue).toBeInstanceOf(McpSchema.InvalidParams);
    expect(badValue.message).not.toContain("Unknown argument");
    const unknown = yield* Effect.flip(callTool("probe", { ...currentArgs, typo: 1 }));
    expect(unknown).toBeInstanceOf(McpSchema.InvalidParams);
    expect(unknown.message).toContain(
      'Unknown argument "typo". Accepted arguments: legacy, records.',
    );
  }).pipe(Effect.provide(registration));
});

it.effect("returns the plain sentence from a tool call", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const read = yield* Effect.flip(callTool("t3_thread_read", {}));
    expect(read.message).toContain("threadId is missing.");
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});
