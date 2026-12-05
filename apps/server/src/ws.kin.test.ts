import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthKinChatScope,
  AuthEnvironmentScope,
  type WorkflowRun,
  type WorkflowStep,
  AuthSessionId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Context from "effect/Context";
import * as RpcTest from "effect/rpc/RpcTest";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import { layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { layerWsRpc } from "./ws.ts";

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  layerTaskFoldersWithGit({ workspaceRoot: "/unused", trackedFolders: [], thread: null }).pipe(
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  ),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const workflowTags = [
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAnswer,
  WS_METHODS.workflowsResume,
  WS_METHODS.workflowsCancel,
  WS_METHODS.workflowsSaveDefinition,
  WS_METHODS.workflowsDeleteDefinition,
] as const;

const workflowRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof workflowTags)[number]
    > => !(workflowTags as ReadonlyArray<string>).includes(tag),
  ),
);

const workflowRun: WorkflowRun = {
  runId: "run-1",
  workflow: "release",
  version: 1,
  title: "Release 1.2",
  status: "paused",
  detail: "build failed: exit 1",
  result: null,
  pauses: 1,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:01:00.000Z",
  endedAt: null,
};

const workflowStep: WorkflowStep = {
  name: "build",
  kind: "step",
  status: "failed",
  attempts: 2,
  detail: "exit 1",
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: "2026-11-01T00:00:10.000Z",
  endedAt: "2026-11-01T00:01:00.000Z",
};

/** A client for the workflow RPCs whose session holds `scopes`; `calls` records what reached the service. */
const makeWorkflowClient = Effect.fn("test.makeWorkflowClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<unknown>,
  definitions?: WorkflowRuntime.WorkflowDefinitions["Service"],
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      // Another client's session beside this one: the answer names only the one that sent it.
      listClientSessions: () =>
        Effect.succeed([
          { current: false, client: { label: "Desktop", deviceType: "desktop" } },
          { current: true, client: { label: "Pixel 9", deviceType: "mobile" } },
        ] as never),
    }),
    Layer.mock(Workflows.Workflows)({
      get: (runId) =>
        runId === workflowRun.runId
          ? Effect.succeed({ run: workflowRun, steps: [workflowStep], references: [] })
          : Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId })),
      answer: (runId, name, value, answeredBy) =>
        Effect.sync(() => calls.push({ answer: [runId, name], value, answeredBy })),
      resume: (runId) => Effect.sync(() => calls.push({ resume: runId })),
      cancel: (runId, reason) => Effect.sync(() => calls.push({ cancel: runId, reason })),
    }),
    definitions === undefined
      ? Layer.mock(WorkflowRuntime.WorkflowDefinitions)({})
      : Layer.succeed(WorkflowRuntime.WorkflowDefinitions, definitions),
  );
  return yield* RpcTest.makeClient(workflowRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("workflow-test"),
          subject: "workflow-test",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        {},
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});

const layerWorkflowRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

it.effect.each([
  { host: "Kin", scopes: AuthAdministrativeClientScopes, outcome: "owner refused" },
  { host: "Kin", scopes: [AuthKinChatScope], outcome: "teammate refused" },
  { host: "T3", scopes: AuthAdministrativeClientScopes, outcome: "allowed" },
])(
  "workflow definition writes with persisted Workflows on: $host $outcome",
  ({ host, scopes, outcome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { settingsPath, workflowsDir } = yield* ServerConfigModule.ServerConfig;
      yield* fs.writeFileString(settingsPath, JSON.stringify({ workflowsEnabled: true }));
      const settings = yield* ServerSettings.readServerSettingsFromDisk.pipe(
        Effect.provide(ManagedPolicy.layerTest()),
      );
      yield* fs.makeDirectory(workflowsDir, { recursive: true });
      const existing = path.join(workflowsDir, "existing.ts");
      const added = path.join(workflowsDir, "added.ts");
      const source = (name: string) =>
        `T3.workflow("${name}", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () => Effect.succeed("hello"));`;
      yield* fs.writeFileString(existing, source("existing"));

      const writes: string[] = [];
      const gated = yield* WorkflowRuntime.gate(
        WorkflowRuntime.make(
          Effect.succeed(() => Layer.succeed(Workflows.Workflows, Workflows.off)),
          workflowsDir,
          Effect.succeed(false),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            watch: () => Stream.never,
            writeFileString: (file, value, options) =>
              Effect.sync(() => writes.push(file)).pipe(
                Effect.andThen(fs.writeFileString(file, value, options)),
              ),
          }),
        ),
        workflowsDir,
      );
      // Leave the real definition service enabled to test the RPC fence independently of the lock.
      assert.isTrue(settings.workflowsEnabled);
      yield* gated.turn(settings.workflowsEnabled);
      const client = yield* makeWorkflowClient(
        scopes,
        [],
        Context.get(gated.context, WorkflowRuntime.WorkflowDefinitions),
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: host === "Kin" })),
        ),
      );
      const save = client[WS_METHODS.workflowsSaveDefinition]({
        name: "added.ts",
        source: source("added"),
      });
      const remove = client[WS_METHODS.workflowsDeleteDefinition]({ name: "existing.ts" });
      if (outcome === "teammate refused") {
        assert.equal((yield* Effect.flip(save))._tag, "EnvironmentAuthorizationError");
        assert.equal((yield* Effect.flip(remove))._tag, "EnvironmentAuthorizationError");
      } else if (outcome === "owner refused") {
        const refused = {
          changed: false,
          problems: [{ message: "Workflow definitions are disabled on Avalon Flow hosts." }],
        };
        assert.deepEqual(yield* save, refused);
        assert.deepEqual(yield* remove, refused);
      } else {
        assert.deepEqual(yield* save, { changed: true, problems: [] });
        assert.deepEqual(yield* remove, { changed: true, problems: [] });
        assert.equal(yield* fs.readFileString(added), source("added"));
        assert.isFalse(yield* fs.exists(existing));
        return;
      }
      assert.deepEqual(writes, []);
      assert.isFalse(yield* fs.exists(added));
      assert.equal(yield* fs.readFileString(existing), source("existing"));
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);
