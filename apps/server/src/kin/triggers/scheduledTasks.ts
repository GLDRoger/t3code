import {
  KinAgentId,
  KinChatId,
  KinMessageId,
  KinOrgId,
  KinScheduledTaskCard,
  KinTriggerSchedule,
  KinTriggerSubject,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as KinHandler from "../handler/KinHandler.ts";
import { scheduleLead, sourceOf } from "../handler/kinds/nativeTask.ts";
import { armed, cardState, isScheduledTask, scheduledTaskWidgetId } from "../handler/kinds/task.ts";
import * as LeadDelivery from "../lead/LeadDelivery.ts";
import { bootstrapLeadProject, leadProjectId } from "../lead/leadProject.ts";
import { CHIEF_OF_STAFF_DOMAIN, liveLead } from "../lead/orgLeads.ts";
import * as Memory from "../memory/Memory.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import {
  nextRun,
  readScheduledTask,
  scheduleOf,
  scheduledTaskTriggerId,
} from "../widgets/scheduledTaskCard.ts";
import { missedCheckIns } from "../pulse/checkInCatchUp.ts";
import { followOwnerZone, seedCheckIns } from "../pulse/checkInSeeds.ts";
import { askerOf, cardChatFor, sharedChatOf, wordsReadable } from "./deferralOrigin.ts";
import * as KinTriggerInbox from "./KinTriggerInbox.ts";
import { makeNativeTap } from "./nativeTap.ts";
import * as KinSchedules from "./kinSchedules.ts";
import { makeFeeds } from "../numbers/feeds.ts";
import { pauseTriggers } from "./KinTriggerStore.ts";
import { MINUTE_MS } from "../durations.ts";

const encodeSchedule = Schema.encodeEffect(Schema.fromJsonString(KinTriggerSchedule));
const encodeSubject = Schema.encodeEffect(Schema.fromJsonString(KinTriggerSubject));
const decodeCard = Schema.decodeUnknownEffect(KinScheduledTaskCard);
const encodeCard = Schema.encodeEffect(KinScheduledTaskCard);
const cardJson = Schema.encodeEffect(Schema.fromJsonString(KinScheduledTaskCard));

/** Writes the standing card: in place when it exists, else posted to `chatId`. */
const writeCard = Effect.fn("KinScheduledTasks.writeCard")(function* (input: {
  readonly orgId: KinOrgId;
  readonly itemId: string;
  readonly chatId: KinChatId | null;
  readonly state: KinScheduledTaskCard;
  readonly closed: boolean;
  readonly now: number;
}) {
  const repo = yield* Repository.KinChatRepository;
  const cards = yield* LeadDelivery.makeCardWriter;
  const widgetId = scheduledTaskWidgetId(input.orgId, input.itemId);
  const existing = yield* repo.getWidget({ orgId: input.orgId, widgetId });
  const state = yield* encodeCard(input.state);
  if (Option.isSome(existing)) {
    const before = yield* decodeCard(existing.value.state).pipe(Effect.option);
    const same =
      Option.isSome(before) &&
      (yield* cardJson(before.value)) === (yield* cardJson(input.state)) &&
      (existing.value.closedAt !== null) === input.closed;
    if (same) return existing.value;
    return yield* cards.update(existing.value, state, input.now, input.closed);
  }
  if (input.chatId === null || input.closed) return undefined;
  // A check-in is listed in Settings › Check-ins; a card for it in the chat is only noise.
  const sql = yield* SqlClient.SqlClient;
  const [checkIn] = yield* sql`SELECT 1 FROM kin_schedules WHERE org_id = ${input.orgId}
    AND schedule_id = ${input.itemId} AND check_in = 1 LIMIT 1`;
  if (checkIn !== undefined) return undefined;
  return yield* cards.post(
    input.orgId,
    input.chatId,
    KinMessageId.make(widgetId),
    `Scheduled: ${input.state.title}.`,
    { widgetId, type: "scheduled_task", state },
    input.now,
  );
});

/**
 * Arms, re-arms or disarms one org's scheduled tasks from a memory snapshot. Pause and Delete are
 * server state: a pause holds until Resume, and a delete until the item changes or is cancelled.
 */
export const syncScheduledTasks = Effect.fn("KinScheduledTasks.sync")(function* (input: {
  readonly orgId: KinOrgId;
  readonly items: ReadonlyArray<MemoryItemHead & { readonly duplicate?: boolean }>;
  /** True when `items` is the whole snapshot, so a missing task is disarmed. */
  readonly complete: boolean;
  readonly timeZone: string;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* Repository.KinChatRepository;
  const { orgId, timeZone, now } = input;
  const tasks = input.items.filter((item) => item.orgId === orgId && isScheduledTask(item));
  const present = new Set<string>(tasks.map((item) => item.id));
  const stored = yield* sql<{ itemId: string }>`SELECT item_id AS "itemId"
    FROM kin_scheduled_tasks WHERE org_id = ${orgId} AND state <> 'disarmed' ORDER BY item_id`;
  const gone = input.complete ? stored.filter((row) => !present.has(row.itemId)) : [];
  const disarm = Effect.fn("KinScheduledTasks.disarm")(function* (itemId: string) {
    yield* sql`UPDATE kin_scheduled_tasks SET state = 'disarmed', run_now_at = NULL,
          updated_at = ${now}
        WHERE org_id = ${orgId} AND item_id = ${itemId} AND state <> 'disarmed'`;
    yield* pauseTriggers(orgId, [scheduledTaskTriggerId(itemId)], now);
    const widget = yield* repo.getWidget({ orgId, widgetId: scheduledTaskWidgetId(orgId, itemId) });
    if (Option.isSome(widget) && widget.value.closedAt === null) {
      const card = yield* decodeCard(widget.value.state);
      yield* writeCard({
        orgId,
        itemId,
        chatId: null,
        state: { ...card, status: "deleted", nextRunAt: null },
        closed: true,
        now,
      });
    }
  });
  for (const { itemId } of gone) yield* sql.withTransaction(disarm(itemId));
  for (const item of tasks) {
    const every = item.every;
    if (every === undefined) continue;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* readScheduledTask(sql, orgId, item.id);
        if (!armed(item)) {
          if (row !== undefined && row.state !== "disarmed") yield* disarm(item.id);
          return;
        }
        // Delete holds until the lead cancels the item, or the owner changes it.
        if (row?.state === "deleted" && row.recordedAt === item.recorded_at) return;
        let chatId: KinChatId | null = null;
        // Once its chat was shared, a scheduled task speaks in its lead's owner chat instead.
        if (item.chat !== undefined) {
          const lead = yield* liveLead(sql, orgId, {
            chatId: item.chat,
            prefer: CHIEF_OF_STAFF_DOMAIN,
          });
          chatId = yield* cardChatFor(sql, orgId, item.chat, lead?.ownerChatId ?? null);
        }
        if (chatId === null)
          chatId =
            (yield* liveLead(sql, orgId, { prefer: CHIEF_OF_STAFF_DOMAIN }))?.ownerChatId ?? null;
        const paused = row?.state === "active" && row.paused === 1;
        yield* sql`INSERT INTO kin_scheduled_tasks (org_id, item_id, chat_id, state, paused,
            recorded_at, run_now_at, updated_at)
          VALUES (${orgId}, ${item.id}, ${chatId}, 'active', 0, ${item.recorded_at}, NULL, ${now})
          ON CONFLICT (org_id, item_id) DO UPDATE SET chat_id = excluded.chat_id,
            state = 'active', paused = ${paused ? 1 : 0}, recorded_at = excluded.recorded_at,
            updated_at = excluded.updated_at
          WHERE kin_scheduled_tasks.state <> 'active' OR kin_scheduled_tasks.recorded_at <> excluded.recorded_at
            OR kin_scheduled_tasks.chat_id IS NOT excluded.chat_id`;
        const triggerId = scheduledTaskTriggerId(item.id);
        const schedule = yield* encodeSchedule(scheduleOf(every));
        const [trigger] = yield* sql<{
          schedule: string;
          enabled: number;
          nextRunAt: number | null;
          timeZone: string;
        }>`
          SELECT schedule_json AS schedule, enabled, next_run_at AS "nextRunAt", time_zone AS "timeZone"
          FROM kin_triggers WHERE org_id = ${orgId} AND trigger_id = ${triggerId} ORDER BY trigger_id`;
        const next = paused
          ? null
          : trigger !== undefined &&
              trigger.schedule === schedule &&
              trigger.timeZone === timeZone &&
              trigger.enabled === 1 &&
              trigger.nextRunAt !== null
            ? trigger.nextRunAt
            : nextRun(every, now, timeZone);
        if (trigger === undefined) {
          const subject = yield* encodeSubject({ type: "scheduled_task", itemId: item.id });
          yield* sql`INSERT INTO kin_triggers (trigger_id, org_id, subject_json, schedule_json,
              time_zone, enabled, next_run_at, last_fire_id, created_at, updated_at)
            VALUES (${triggerId}, ${orgId}, ${subject}, ${schedule}, ${timeZone}, ${paused ? 0 : 1},
              ${next}, NULL, ${now}, ${now})`;
        } else if (
          trigger.schedule !== schedule ||
          trigger.timeZone !== timeZone ||
          trigger.enabled !== (paused ? 0 : 1) ||
          trigger.nextRunAt !== next
        )
          yield* sql`UPDATE kin_triggers SET schedule_json = ${schedule}, time_zone = ${timeZone},
              enabled = ${paused ? 0 : 1}, next_run_at = ${next}, updated_at = max(updated_at, ${now})
            WHERE org_id = ${orgId} AND trigger_id = ${triggerId}`;
        const existing = yield* repo.getWidget({
          orgId,
          widgetId: scheduledTaskWidgetId(orgId, item.id),
        });
        const lastRun = Option.isSome(existing)
          ? Option.match(yield* decodeCard(existing.value.state).pipe(Effect.option), {
              onNone: () => null,
              onSome: (card) => card.lastRun,
            })
          : null;
        yield* writeCard({
          orgId,
          itemId: item.id,
          chatId,
          state: cardState(
            { id: item.id, title: item.title, every },
            timeZone,
            paused ? "paused" : "active",
            next,
            lastRun,
          ),
          closed: false,
          now,
        });
      }),
    );
  }
});

export class KinScheduledTasksError extends Schema.TaggedError<KinScheduledTasksError>()(
  "KinScheduledTasksError",
  { orgId: KinOrgId, cause: Schema.Defect() },
) {}

export class KinScheduledTasks extends Context.Service<
  KinScheduledTasks,
  {
    readonly reconcile: (orgId: KinOrgId) => Effect.Effect<void, KinScheduledTasksError>;
  }
>()("t3/kin/triggers/scheduledTasks/KinScheduledTasks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const inbox = yield* KinTriggerInbox.KinTriggerInbox;
  const memory = yield* Memory.Memory;
  const repo = yield* Repository.KinChatRepository;
  const ticks = yield* Scheduler.Scheduler;
  const schedules = yield* KinSchedules.KinSchedules;
  const handler = yield* KinHandler.KinHandler;
  const stageManualFires = yield* makeNativeTap();
  const projects = yield* ProjectService.ProjectService;
  /**
   * Keeps each native schedule's card a view of its task: posted once, in its chat or, once that
   * was shared, the lead's owner chat; closed when the task is gone, whichever screen removed it.
   */
  const syncNative = Effect.fn("KinScheduledTasks.syncNative")(function* (orgId: KinOrgId) {
    const write = (input: Parameters<typeof writeCard>[0]) =>
      writeCard(input).pipe(
        Effect.provideService(Repository.KinChatRepository, repo),
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    const now = yield* Clock.currentTimeMillis;
    for (const { row, task, on, nextRunAt } of yield* KinSchedules.listScheduleStates(sql, orgId)) {
      const widgetId = scheduledTaskWidgetId(orgId, row.scheduleId);
      const widget = yield* repo.getWidget({ orgId, widgetId });
      const card = Option.isSome(widget)
        ? Option.getOrUndefined(yield* decodeCard(widget.value.state).pipe(Effect.option))
        : undefined;
      if (task === undefined || row.deletedAt !== null) {
        if (row.runNowAt !== null) continue;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const removed = yield* sql`DELETE FROM kin_schedules
              WHERE org_id = ${orgId} AND task_id = ${row.taskId} AND run_now_at IS NULL
              RETURNING task_id`;
            if (removed.length > 0 && card !== undefined)
              yield* write({
                orgId,
                itemId: row.scheduleId,
                chatId: null,
                state: { ...card, status: "deleted", nextRunAt: null },
                closed: true,
                now,
              });
          }),
        );
        continue;
      }
      const every = KinSchedules.everyOf(task, row.looseAt) ?? card?.every;
      if (every === undefined) continue;
      // A check-in has no card to post (`writeCard`).
      if (Option.isNone(widget) && row.checkIn === 1) continue;
      const chatOwn = yield* sharedChatOf(sql, orgId, sourceOf(row));
      const askedBy = chatOwn === undefined ? undefined : yield* askerOf(sql, orgId, row.saidBy);
      // A room's own shows its title only while everyone there could read where it was set.
      const titled = chatOwn === undefined || (yield* wordsReadable(sql, orgId, row.sourceEvent));
      const state = {
        itemId: row.scheduleId,
        title: titled ? task.title : "",
        every,
        timeZone: KinSchedules.hostTimeZone(),
        status: on ? ("active" as const) : ("paused" as const),
        nextRunAt,
        around: KinSchedules.isAround(task, row.looseAt),
        lastRun: card?.lastRun ?? null,
        ...(askedBy === undefined ? {} : { askedBy }),
        ...(card?.overlapSkipped === undefined ? {} : { overlapSkipped: card.overlapSkipped }),
      };
      // Most passes change nothing: an open card that already reads so is left without a write.
      if (
        card !== undefined &&
        Option.isSome(widget) &&
        widget.value.closedAt === null &&
        (yield* cardJson(card)) === (yield* cardJson(state))
      )
        continue;
      const lead = Option.isSome(widget) ? undefined : yield* scheduleLead(sql, orgId, row.agentId);
      const chatId = Option.isSome(widget)
        ? null
        : chatOwn?.open === true
          ? chatOwn.chatId
          : yield* cardChatFor(sql, orgId, row.chatId, lead?.ownerChatId ?? null);
      yield* sql.withTransaction(
        write({ orgId, itemId: row.scheduleId, chatId, state, closed: false, now }),
      );
    }
  });

  const reconcile = Effect.fn("KinScheduledTasks.drain")(
    function* (orgId: KinOrgId) {
      // A feed the owner confirmed on a numbers card gets its schedule here, once.
      yield* makeFeeds(orgId, schedules).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.catch((cause) => Effect.logWarning("Kin numbers feeds not made", { orgId, cause })),
      );
      // Pause, resume and delete take effect before Run now is handed to the handler.
      yield* schedules
        .applyTaps(orgId)
        .pipe(
          Effect.catch((cause) => Effect.logWarning("Kin schedule taps failed", { orgId, cause })),
        );
      yield* stageManualFires(orgId);
      yield* handler.drainNative(orgId);
      yield* syncNative(orgId);
    },
    (effect, orgId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new KinScheduledTasksError({
              orgId,
              cause: isSqlError(cause) ? toPersistenceSqlError("KinScheduledTasks")(cause) : cause,
            }),
        ),
      ),
  );

  /**
   * A lead's project is made at its first wake-up; its check-ins launch into it, so it is made here
   * first, for a new lead or one from before this. A failure waits a while; a wake-up also makes it.
   */
  const projectReady = new Set<string>();
  const projectFailedAt = new Map<string, number>();
  const ensureLeadProjects = Effect.fn("KinScheduledTasks.ensureLeadProjects")(function* (
    orgId: KinOrgId,
  ) {
    const leads = yield* sql<{ agentId: string; name: string; orgName: string }>`SELECT
        l.agent_id AS "agentId", l.name, o.name AS "orgName"
      FROM kin_leads l
      JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id AND a.retired_at IS NULL
      JOIN kin_orgs o ON o.org_id = l.org_id
      WHERE l.org_id = ${orgId} ORDER BY l.agent_id`;
    const now = yield* Clock.currentTimeMillis;
    for (const lead of leads) {
      const key = `${orgId}:${lead.agentId}`;
      if (projectReady.has(key) || now - (projectFailedAt.get(key) ?? -Infinity) < 10 * 60_000)
        continue;
      const agentId = KinAgentId.make(lead.agentId);
      yield* projects.getById(leadProjectId(orgId, agentId)).pipe(
        Effect.flatMap((found) =>
          Option.isSome(found)
            ? Effect.void
            : memory.prepareWakeup(orgId, undefined, { lead: agentId }).pipe(
                Effect.flatMap((pinned) =>
                  bootstrapLeadProject(projects, {
                    orgId,
                    agentId,
                    workspaceRoot: pinned.read,
                    orgName: lead.orgName,
                    name: lead.name,
                  }),
                ),
              ),
        ),
        Effect.matchEffect({
          onSuccess: () => Effect.sync(() => projectReady.add(key)),
          onFailure: (cause) =>
            Effect.sync(() => projectFailedAt.set(key, now)).pipe(
              Effect.andThen(Effect.logWarning("Kin lead project not made", { key, cause })),
            ),
        }),
      );
    }
  });

  yield* KinSchedules.watchStrayTasks().pipe(Effect.forkScoped);
  const seeded = new Set<string>();
  const lastMinutely = new Map<string, number>();
  yield* ticks.register(
    "kin-scheduled-tasks",
    Effect.gen(function* () {
      const orgs = yield* sql<{
        orgId: string;
      }>`SELECT org_id AS "orgId" FROM kin_orgs ORDER BY org_id`;
      for (const { orgId } of orgs) {
        const now = yield* Clock.currentTimeMillis;
        // Lead projects and the owner's zone change rarely and matter at minute grain.
        const minutely = now - (lastMinutely.get(orgId) ?? -Infinity) >= MINUTE_MS;
        if (minutely) lastMinutely.set(orgId, now);
        if (minutely)
          yield* ensureLeadProjects(KinOrgId.make(orgId)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Kin lead projects scan failed", { orgId, cause }),
            ),
          );
        if (!seeded.has(orgId))
          yield* seedCheckIns(KinOrgId.make(orgId), schedules).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.tap((wrote) =>
              Effect.sync(() => {
                if (wrote) seeded.add(orgId);
              }),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Kin default check-ins not written", { orgId, cause }),
            ),
          );
        else if (minutely)
          yield* followOwnerZone(KinOrgId.make(orgId), schedules).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.catch((cause) =>
              Effect.logWarning("Kin default check-ins not moved to the owner's zone", {
                orgId,
                cause,
              }),
            ),
          );
        // A check-in the host slept through fires now, in this pass's drain.
        yield* missedCheckIns(KinOrgId.make(orgId), yield* Clock.currentTimeMillis).pipe(
          Effect.flatMap((fires) =>
            Effect.forEach(fires, (fire) => inbox.put(fire, Date.parse(fire.firedAt)), {
              discard: true,
            }),
          ),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catch((cause) =>
            Effect.logWarning("Kin missed check-ins not caught up", { orgId, cause }),
          ),
        );
        yield* reconcile(KinOrgId.make(orgId)).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Kin scheduled tasks tick failed", { orgId, cause }),
          ),
        );
      }
    }).pipe(
      Effect.catch((cause) => Effect.logWarning("Kin scheduled tasks scan failed", { cause })),
    ),
  );
  return KinScheduledTasks.of({ reconcile });
});

export const layer = Layer.effect(KinScheduledTasks, make).pipe(
  Layer.provide(MemoryCache.layer),
  Layer.provideMerge(KinSchedules.layer),
);

export const layerWithHandler = layer.pipe(Layer.provideMerge(KinHandler.layer));

export { isScheduledTask, scheduledTaskWidgetId };
