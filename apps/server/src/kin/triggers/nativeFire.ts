import { KinTriggerFireId, KinTriggerFired } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { iso } from "../dayText.ts";
import { leadProjectId } from "../lead/leadProject.ts";
import type { KinSchedule } from "./kinSchedules.ts";
import type { NativeTask } from "./scheduleLive.ts";

export const matchesNativeTask = (schedule: KinSchedule, task: NativeTask) =>
  task.threadId === null &&
  (task.threadMode ?? "new_thread") === "new_thread" &&
  task.projectId === leadProjectId(schedule.orgId, schedule.agentId) &&
  ["fixed_time", "interval", "once"].includes(task.scheduleType ?? "");

export const matchesNativeInbox = (
  task: NativeTask,
  thread: { readonly projectId: string; readonly deletedAt: unknown },
) => thread.projectId === task.projectId && thread.deletedAt === null;

const decodeFire = Schema.decodeEffect(KinTriggerFired);

export const nativeFire = (
  schedule: Pick<KinSchedule, "orgId" | "scheduleId" | "taskId">,
  run: string,
  startedAt: number,
  now: number,
) =>
  decodeFire({
    fireId: KinTriggerFireId.make(`ns:${schedule.taskId}:${run}`),
    orgId: schedule.orgId,
    dueAt: iso(startedAt),
    firedAt: iso(now),
    lateByMs: Math.max(0, now - startedAt),
    payload: {
      kind: "time",
      triggerId: `native:${schedule.scheduleId}`,
      subject: { type: "scheduled_task", itemId: schedule.scheduleId },
    },
  });

export const nativeTapRange = (
  sql: SqlClient.SqlClient,
  row: Pick<KinSchedule, "orgId" | "scheduleId" | "taskId">,
) => {
  const prefix = `ns:${row.taskId}:tap`;
  return sql`org_id = ${row.orgId}
    AND fire_id >= ${`${prefix}:`} AND fire_id < ${`${prefix};`}
    AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.payload.triggerId') END = ${`native:${row.scheduleId}`}`;
};

export const lastNativeTapAt = Effect.fn("KinSchedules.lastNativeTapAt")(function* (
  sql: SqlClient.SqlClient,
  row: Parameters<typeof nativeTapRange>[1],
  from: number,
  through: number,
) {
  const [tap] = yield* sql<{
    at: number | null;
  }>`SELECT max(received_at) AS at FROM kin_trigger_inbox
    WHERE ${nativeTapRange(sql, row)} AND received_at BETWEEN ${from} AND ${through}`.pipe(
    NodeSqliteClient.readOnly,
  );
  return tap?.at ?? null;
});
