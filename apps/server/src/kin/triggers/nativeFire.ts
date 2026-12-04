import { KinTriggerFireId, KinTriggerFired } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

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
