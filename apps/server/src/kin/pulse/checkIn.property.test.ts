import { assert, it, layer } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import { KinAgentId, KinMemoryItemId, KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { nextScheduledRunAt } from "../../scheduledTasks/Schedule.ts";
import {
  isAround,
  LOOSE_AFTER_MINUTES,
  LOOSE_BEFORE_MINUTES,
  looseSpanMinutes,
  type NativeTask,
} from "../triggers/kinSchedules.ts";
import { freeAt, heldAt, holdRule } from "../triggers/quietHours.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { looseOffsetMs, queueCheckIn } from "./checkIn.ts";

const MINUTE = 60_000;
const task: NativeTask = {
  title: "Morning check-in",
  prompt: "Morning check-in.",
  enabled: 1,
  projectId: "project",
  threadId: null,
  threadMode: "new_thread",
  scheduleType: "fixed_time",
  timeOfDay: null,
  weekdays: null,
  nextRunAt: null,
};
const int = (min: number, max: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max })));
const text = Arbitrary.schema(Schema.String);
const clock = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

it.prop(
  "a loose slot's minute is a whole minute inside its window, the same every time it is worked out",
  [text, text],
  ([scheduleId, slot]) => {
    const offset = looseOffsetMs(scheduleId, slot);
    return (
      offset % MINUTE === 0 &&
      offset >= 0 &&
      offset <= (LOOSE_BEFORE_MINUTES + LOOSE_AFTER_MINUTES) * MINUTE &&
      looseOffsetMs(scheduleId, slot) === offset
    );
  },
);

it.prop(
  "a check-in around a time comes at a minute from five before it to twenty after",
  [int(0, 24 * 60 - 1), text, text],
  ([minutes, scheduleId, slot]) => {
    const at = clock(minutes);
    // The native task's time Kin keeps for "around `at`" is the one it still reads as around.
    const start = Array.from({ length: 24 * 60 }, (_, m) => m).find((m) =>
      isAround({ ...task, timeOfDay: clock(m) }, at),
    );
    if (start === undefined) return false;
    const fires = start + looseOffsetMs(scheduleId, slot, looseSpanMinutes(at)) / MINUTE;
    return fires >= minutes - LOOSE_BEFORE_MINUTES && fires <= minutes + LOOSE_AFTER_MINUTES;
  },
);

const ZONES = [
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Australia/Lord_Howe",
  "America/Santiago",
] as const;
const YEAR_START = Date.parse("2026-01-01T00:00:00Z");
const dayOf = (at: DateTime.Zoned) => {
  const { year, month, day } = DateTime.toParts(at);
  return Date.UTC(year, month - 1, day);
};

it.prop(
  "a daily slot fires once on each day in the host's zone, through clock changes",
  [Arbitrary.schema(Schema.Literals(ZONES)), int(0, 364 * 24 * 60), int(0, 24 * 60 - 1)],
  ([timeZone, startMinute, minutes]) => {
    const schedule = { type: "fixed_time", timeOfDay: clock(minutes) } as const;
    let from = DateTime.makeZonedUnsafe(YEAR_START + startMinute * MINUTE, { timeZone });
    let previous: number | undefined;
    for (let run = 0; run < 3; run += 1) {
      const next = nextScheduledRunAt(schedule, from);
      if (next === null || !DateTime.isZoned(next)) return false;
      const wait = DateTime.toEpochMillis(next) - DateTime.toEpochMillis(from);
      // Never now or earlier, and never a whole day past one it should have taken.
      if (wait <= 0 || wait > 25 * 60 * MINUTE) return false;
      const day = dayOf(next);
      if (previous !== undefined && day !== previous + 86_400_000) return false;
      previous = day;
      from = next;
    }
    return true;
  },
);

it.prop(
  "a line held for someone goes at the first minute they are free on their own clock, never sooner",
  [int(0, 4), int(0, 47), int(0, 47), int(0, 127), int(0, 92), int(1, 40), int(0, 365 * 24 * 60)],
  ([zone, from, to, dayBits, start, length, minute]) => {
    const days = [0, 1, 2, 3, 4, 5, 6].filter((day) => (dayBits >> day) & 1);
    const rule = holdRule(
      ZONES[zone]!,
      { from: clock(from * 30), to: clock(to * 30) },
      {
        days,
        start: clock(start * 15),
        // Past midnight it wraps: a night shift.
        end: clock((start * 15 + length * 15) % (24 * 60)),
      },
    );
    const now = YEAR_START + minute * MINUTE + 17_000;
    const free = freeAt(rule, now);
    if (free === now) return heldAt(rule, now) === undefined;
    if (free % MINUTE !== 0 || free <= now) return false;
    for (let at = Math.ceil(now / MINUTE) * MINUTE; at < free; at += MINUTE)
      if (heldAt(rule, at) === undefined) return false;
    return heldAt(rule, free) === undefined;
  },
);

const queueLayer = KinEventQueue.layer.pipe(
  Layer.provideMerge(KinPersistence.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

layer(queueLayer)("check-in choices", (it) => {
  it.effect.prop(
    "renaming an exact check-in does not change what queues",
    [
      Arbitrary.schema(Schema.Literals(["news", "day_ahead", "day_done"])),
      Arbitrary.schema(Schema.Literals(["skip", "skip_days_off", "send"])),
      Arbitrary.schema(Schema.Boolean),
      Arbitrary.schema(Schema.Boolean),
      int(0, 6),
      int(0, 0xffff),
    ],
    ([brings, whenQuiet, weekNumbers, linked, day, suffix]) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orgId = KinOrgId.make("exact-check");
        const agentId = KinAgentId.make("lead");
        const stamp = "2026-11-09T00:00:00.000Z";
        const at = Date.parse(stamp) + day * 86_400_000 + 9 * 60 * MINUTE;
        yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${stamp})`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
          VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', ${stamp})`;
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
          VALUES (${agentId}, ${orgId}, 'Dispatch', 'lead', 'rhea', ${stamp})`;
        yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, direct_key, last_seq, created_at)
          VALUES (${orgId}, 'direct', 'direct', 'rhea:lead', 0, ${stamp})`;
        yield* sql`INSERT INTO kin_leads (org_id, agent_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
          VALUES (${orgId}, ${agentId}, 'Dispatch', 0, '{}', '[]', 'direct')`;
        yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '08:30', '18:30',
          '03:00', 0, 1, '09:00', '[]')`;
        const run = Effect.fn("test.renamedExactCheckIn")(function* (id: string, target: string) {
          const scheduleId = KinMemoryItemId.make(id);
          const covers = linked ? KinMemoryItemId.make(target) : null;
          const body = {
            orgId,
            agentId,
            title: "Stock check",
            what: "Look at stock.",
            looseAt: null,
            zone: "UTC",
            outside: { lines: [], seen: [] },
          };
          const first = linked
            ? yield* queueCheckIn({
                ...body,
                scheduleId: KinMemoryItemId.make(target),
                at,
                dueAt: at,
                shape: { brings: "news", whenQuiet: "send", weekNumbers: false, covers: null },
              })
            : undefined;
          const second = yield* queueCheckIn({
            ...body,
            scheduleId,
            at: at + MINUTE,
            dueAt: at + MINUTE,
            shape: { brings, weekNumbers, whenQuiet, covers },
          });
          const events = yield* sql<{
            body: string;
          }>`SELECT json_remove(json, '$.eventId', '$.dedupeKey',
            '$.checkIn.scheduleId', '$.checkIn.covers') AS body FROM kin_events
            WHERE org_id = ${orgId} ORDER BY received_at`;
          yield* sql`DELETE FROM kin_events WHERE org_id = ${orgId}`;
          return { first, second, events };
        });
        const a = yield* run("checkin-weekly", `checkin-left-${suffix}`);
        const b = yield* run(`checkin-right-${suffix}`, `checkin-second-${suffix}`);
        assert.deepStrictEqual(a, b);
        yield* sql`DELETE FROM kin_trigger_settings WHERE org_id = ${orgId}`;
        yield* sql`DELETE FROM kin_leads WHERE org_id = ${orgId}`;
        yield* sql`DELETE FROM kin_chats WHERE org_id = ${orgId}`;
        yield* sql`DELETE FROM kin_agents WHERE org_id = ${orgId}`;
        yield* sql`DELETE FROM kin_people WHERE org_id = ${orgId}`;
        yield* sql`DELETE FROM kin_orgs WHERE org_id = ${orgId}`;
      }),
  );
});
