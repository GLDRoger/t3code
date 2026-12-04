import { KinChatId, KinScheduledTaskCard, type KinOrgId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { KinChatHub } from "../chat/KinChatHub.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import { iso } from "../dayText.ts";
import { MINUTE_MS } from "../durations.ts";
import { notice, scheduledTaskWidgetId } from "../handler/kinds/task.ts";
import { makeCardWriter } from "../lead/LeadDelivery.ts";
import * as KinTriggerInbox from "./KinTriggerInbox.ts";
import { type KinSchedule, readNativeTask, readSchedule } from "./kinSchedules.ts";
import { matchesNativeInbox, matchesNativeTask, nativeFire, nativeTapRange } from "./nativeFire.ts";

import { KIN_SCHEDULE_TASK_PREFIX } from "./taskIds.ts";

const HANDOFF_LIMIT_MS = 3 * MINUTE_MS;
const refused = "Avalon Flow couldn't start it now. Ask your agent in the chat.";
const decodeCard = Schema.decodeUnknownOption(KinScheduledTaskCard);

export const nativeTapPending = Effect.fn("KinSchedules.nativeTapPending")(function* (
  sql: SqlClient.SqlClient,
  row: KinSchedule,
) {
  if (row.runNowAt !== null) return true;
  const [pending] = yield* sql`SELECT 1 FROM kin_trigger_inbox
    WHERE ${nativeTapRange(sql, row)} AND consumed_at IS NULL
    ORDER BY fire_id LIMIT 1`.pipe(NodeSqliteClient.readOnly);
  return pending !== undefined;
});

export const makeNativeTap = Effect.fn("KinSchedules.makeNativeTap")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const inbox = yield* KinTriggerInbox.KinTriggerInbox;
  const repo = yield* Repository.KinChatRepository;
  const hub = yield* Effect.serviceOption(KinChatHub);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const cards = yield* makeCardWriter;

  const refuse = Effect.fn("KinSchedules.refuseNativeTap")(function* (
    row: KinSchedule,
    pressedAt: number,
    receipt: string,
    now: number,
  ) {
    const { orgId, scheduleId } = row;
    const widget = yield* repo.getWidget({
      orgId,
      widgetId: scheduledTaskWidgetId(orgId, scheduleId),
    });
    if (Option.isSome(widget) && widget.value.closedAt === null) {
      const card = decodeCard(widget.value.state);
      if (
        Option.isSome(card) &&
        card.value.lastRun?.status === "running" &&
        card.value.lastRun.at === iso(pressedAt)
      )
        yield* cards.update(
          widget.value,
          {
            ...card.value,
            lastRun: { at: iso(pressedAt), status: "skipped", note: refused },
          },
          now,
        );
    }
    const [chat] = yield* sql<{ chatId: string }>`SELECT c.chat_id AS "chatId"
      FROM kin_leads l JOIN kin_chats c ON c.org_id = l.org_id AND c.chat_id = l.owner_chat_id
      WHERE l.org_id = ${orgId} AND l.agent_id = ${row.agentId}
        AND c.kind = 'direct' AND c.archived_at IS NULL
      ORDER BY c.chat_id LIMIT 1`;
    if (chat !== undefined) {
      const message = yield* notice(orgId, KinChatId.make(chat.chatId), receipt, refused, now).pipe(
        Effect.provideService(Repository.KinChatRepository, repo),
      );
      if (Option.isSome(hub))
        yield* sql.afterCommit(hub.value.publish({ type: "message.posted", orgId, message }));
    }
  });

  const stage = Effect.fn("KinSchedules.stageNativeTap")(function* (
    orgId: KinOrgId,
    scheduleId: string,
  ) {
    const row = yield* readSchedule(sql, orgId, scheduleId);
    if (row === undefined || row.runNowAt === null) return;
    const pressedAt = row.runNowAt;
    if (row.deletedAt === null) {
      const now = yield* Clock.currentTimeMillis;
      const run = `tap:${SecureRandom.uuidV4Unsafe()}:manual`;
      const expired = now - pressedAt >= HANDOFF_LIMIT_MS;
      const task = expired ? undefined : yield* readNativeTask(sql, row.taskId);
      const thread =
        task === undefined ||
        !row.taskId.startsWith(KIN_SCHEDULE_TASK_PREFIX) ||
        !matchesNativeTask(row, task)
          ? null
          : yield* threads.getThreadShell(row.inboxThreadId);
      if (task === undefined || thread === null || !matchesNativeInbox(task, thread))
        yield* refuse(row, pressedAt, `ns:${row.taskId}:${run}`, now);
      else {
        const fire = yield* nativeFire(row, run, now, now);
        if (!(yield* inbox.put(fire, now)))
          return yield* new KinTriggerInbox.KinTriggerInboxConflict({
            orgId,
            reason: "identity_conflict",
          });
      }
    }
    const cleared = yield* sql`UPDATE kin_schedules SET run_now_at = NULL
        WHERE org_id = ${orgId} AND schedule_id = ${scheduleId} AND run_now_at = ${pressedAt}
        RETURNING schedule_id`;
    if (cleared.length !== 1)
      return yield* new KinTriggerInbox.KinTriggerInboxConflict({
        orgId,
        reason: "identity_conflict",
      });
  }, sql.withTransaction);

  return Effect.fn("KinSchedules.stageNativeTaps")(function* (orgId: KinOrgId) {
    const taps = yield* sql<{ scheduleId: string }>`SELECT schedule_id AS "scheduleId"
      FROM kin_schedules WHERE org_id = ${orgId} AND run_now_at IS NOT NULL
      ORDER BY run_now_at, schedule_id`.pipe(NodeSqliteClient.readOnly);
    for (const { scheduleId } of taps)
      yield* stage(orgId, scheduleId).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Kin schedule tap failed: run now", { orgId, scheduleId, cause }),
        ),
      );
  });
});
