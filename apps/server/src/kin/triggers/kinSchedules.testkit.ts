import * as Crypto from "@effect/platform-node/NodeCrypto";
import { Project, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorCommandRejectedError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { leadProjectId } from "../lead/leadProject.ts";
import * as KinSchedules from "./kinSchedules.ts";
import * as KinTriggerSink from "./KinTriggerSink.ts";
import { projection } from "./threadProjection.testkit.ts";

/** Saves and tombstones rows as the real service would; a native task a test seeds goes on cancel. */
export const recordingSchedules = (saves: KinSchedules.SaveInput[], cancels: string[]) =>
  Layer.effect(
    KinSchedules.KinSchedules,
    Effect.map(SqlClient.SqlClient, (sql) =>
      KinSchedules.KinSchedules.of({
        save: (input) =>
          sql`INSERT OR REPLACE INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
              source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at,
              pending_enabled)
            VALUES (${KinSchedules.scheduleTaskId(input.orgId, input.scheduleId)}, ${input.orgId},
              ${input.scheduleId}, ${input.agentId}, ${input.chatId}, ${input.sourceEvent},
              ${input.saidBy}, ${input.audience ?? "owner_only"}, 'hash', 'inbox', ${input.now},
              ${input.now}, CASE WHEN ${input.resume === true ? 1 : 0} THEN NULL
                ELSE (SELECT pending_enabled FROM kin_schedules
                  WHERE task_id = ${KinSchedules.scheduleTaskId(input.orgId, input.scheduleId)})
                END)`.pipe(
            Effect.tap(() => Effect.sync(() => saves.push(input))),
            Effect.asVoid,
            Effect.orDie,
          ),
        cancel: (orgId, scheduleId) =>
          sql`DELETE FROM scheduled_tasks
            WHERE task_id = ${KinSchedules.scheduleTaskId(orgId, scheduleId)}`.pipe(
            Effect.andThen(sql`UPDATE kin_schedules SET deleted_at = COALESCE(deleted_at, 1)
              WHERE org_id = ${orgId} AND schedule_id = ${scheduleId}`),
            Effect.tap(() => Effect.sync(() => cancels.push(scheduleId))),
            Effect.asVoid,
            Effect.orDie,
          ),
        applyTaps: () => Effect.void,
      }),
    ),
  );

const decodeProject = Schema.decodeSync(Project);
const project = (id: string, title: string, workspaceRoot: string) =>
  decodeProject({
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    deletedAt: null,
  });
/** Projects by id, as T3's service keeps them; `made` holds the ids that exist. */
const knownProjects = (made: Set<string>) =>
  Layer.mock(ProjectService.ProjectService)({
    getById: (projectId) =>
      Effect.succeed(
        made.has(projectId) ? Option.some(project(projectId, "Kin", "/memory")) : Option.none(),
      ),
    bootstrap: (input) =>
      Effect.sync(() => {
        made.add(input.projectId);
        return {
          created: true,
          project: project(input.projectId, input.title, input.workspaceRoot),
        };
      }),
    update: (input) => Effect.succeed(project(input.projectId, "Kin", "/memory")),
  });

/** An archived thread in the lead's project, standing in for its scheduled-runs inbox. */
const leadInbox = (orgId: string, agentId: string) => {
  const view = projection(orgId as never);
  return {
    ...view,
    thread: {
      ...view.thread,
      id: ThreadId.make(`schedule-inbox-${agentId}`),
      projectId: leadProjectId(orgId, agentId),
    },
  };
};

/**
 * The real native scheduler, dispatching through Kin's sink. Inner launches and sends (what
 * would start a bare agent thread) are recorded; `tick` runs one native scheduler pass.
 */
export const nativeScheduler = (
  orgId: string,
  agentId: string,
  recorded: { launches: ThreadLaunchService.ThreadLaunchInput[]; sends: string[] },
  workers: Map<string, Effect.Effect<void>>,
  /** The projects that exist; a launch into any other fails as T3's does. */
  projects = new Set<string>([leadProjectId(orgId, agentId)]),
  inboxFields?: Partial<
    Pick<ReturnType<typeof leadInbox>["thread"], "projectId" | "archivedAt" | "deletedAt">
  >,
) => {
  const base = leadInbox(orgId, agentId);
  const inbox = { ...base, thread: { ...base.thread, ...inboxFields } };
  const inner = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      projects.has(input.projectId)
        ? Effect.sync(() => {
            recorded.launches.push(input);
            return { threadId: base.thread.id, projection: base, resumed: false };
          })
        : Effect.fail(
            new ThreadLaunchService.ThreadLaunchError({
              operation: "resolve-project",
              commandId: input.commandId,
              projectId: input.projectId,
              cause: "Project not found.",
            }),
          ),
  });
  const management = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadProjection: () => Effect.succeed(inbox),
    getThreadShell: (id) =>
      Effect.succeed(
        id === inbox.thread.id
          ? {
              ...liveThreadShell(id, { activeRunId: null }),
              projectId: inbox.thread.projectId,
              archivedAt:
                inbox.thread.archivedAt === null
                  ? null
                  : DateTime.makeUnsafe(inbox.thread.archivedAt),
              deletedAt:
                inbox.thread.deletedAt === null
                  ? null
                  : DateTime.makeUnsafe(inbox.thread.deletedAt),
            }
          : null,
      ),
    sendToThread: (input) =>
      Effect.gen(function* () {
        recorded.sends.push(input.scheduledTaskId ?? "unscheduled");
        return yield* new OrchestratorCommandRejectedError({
          commandId: input.commandId,
          commandType: "test.inner_send",
        });
      }),
  });
  const service = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        KinTriggerSink.wrapTaskDispatch(inner, management).pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
        ),
        Crypto.layer,
        Layer.succeed(Scheduler.Scheduler, {
          register: Effect.fn("KinSchedulesTestkit.register")(function* <E, R>(
            name: string,
            work: Effect.Effect<void, E, R>,
          ) {
            const context = yield* Effect.context<R>();
            workers.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
          }),
        }),
        ManagedPolicy.layerTest(),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.succeed(
          ScheduledTaskService.ScheduledTaskWebhookOrigin,
          Effect.succeed({ relayHookBaseUrl: null }),
        ),
      ),
    ),
  );
  return Layer.mergeAll(service, inner, management, knownProjects(projects));
};
