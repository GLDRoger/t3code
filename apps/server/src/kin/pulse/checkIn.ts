import {
  KinEvent,
  KinEventId,
  KinPulseOutsideLine,
  KinWorkHours,
  type KinAgentId,
  type KinPersonId,
  type KinMemoryItemId,
  type KinOrgId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure, synchronous id hash; Digest would add a service.
import * as NodeCrypto from "node:crypto";

import * as KinEventQueue from "../lead/KinEventQueue.ts";
import { itemSource, stampEvent } from "../lead/OutsideContent.ts";
import {
  everyOf,
  LOOSE_AFTER_MINUTES,
  LOOSE_BEFORE_MINUTES,
  looseSpanMinutes,
  looseWindowStartAt,
  readNativeTask,
  readSchedule,
  timeOnDayOf,
  type CheckInShape,
  type KinSchedule,
} from "../triggers/kinSchedules.ts";
import { dayIn } from "../work/money.ts";
import { endOfDay, ownerZone, startOfDay } from "../work/recordRows.ts";
import * as KinPulse from "./KinPulse.ts";
import { markMailLines, matchLines, outsideKey, type OutsideRead } from "./outside.ts";
import { importedSince } from "./personMorning.ts";
import { openDeclines, reserveDeclines } from "./declines.ts";
import { leftOpen, reserveLeft } from "./leftForCheckIn.ts";
import { markTold, toldBy, untold } from "./told.ts";
import * as KinShell from "../shell/KinShell.ts";
import { sectionOfList } from "../shell/sections.ts";
import { agentQuietUntil } from "../triggers/quietHold.ts";
import { DAY_MS, MINUTE_MS } from "../durations.ts";

const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/**
 * How far into its window a loose slot fires: fixed per schedule and day, so a restart that
 * works it out again lands on the same minute, and the next day lands elsewhere.
 */
export const looseOffsetMs = (
  scheduleId: string,
  slot: string,
  spanMinutes = LOOSE_BEFORE_MINUTES + LOOSE_AFTER_MINUTES,
) =>
  (Number.parseInt(sha(`${scheduleId}\0${slot}`).slice(0, 8), 16) % (spanMinutes + 1)) * MINUTE_MS;

const decodeEvent = Schema.decodeUnknownEffect(KinEvent);
const decodeLines = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(KinPulseOutsideLine)),
);
const OUTSIDE_CAP = 60;

const CONVERSATION_HOLD_CAP_MS = 60 * MINUTE_MS;
const WEEKDAYS = [1, 2, 3, 4, 5];
const decodeHours = Schema.decodeUnknownOption(Schema.fromJsonString(KinWorkHours));

/** The coverer's host slot may be on either side of the company's day boundary. */
const coverDue = Effect.fn("KinPulse.coverDue")(function* (
  row: KinSchedule,
  day: string,
  at: number,
  zones: { readonly host: string; readonly company: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const task = yield* readNativeTask(sql, row.taskId);
  if (task === undefined || (row.pendingEnabled ?? task.enabled) !== 1) return false;
  const every = everyOf(task, row.looseAt);
  if (every === undefined) return false;
  return [-1, 0, 1].some((by) => {
    const slot = timeOnDayOf(at + by * DAY_MS, zones.host, every.at);
    const weekDay = DateTime.toParts(
      DateTime.makeZonedUnsafe(slot, { timeZone: zones.host }),
    ).weekDay;
    return every.days.includes(weekDay) && dayIn(slot, zones.company) === day;
  });
});

const briefOn = (
  sql: SqlClient.SqlClient,
  lane: { readonly orgId: KinOrgId; readonly agentId: KinAgentId },
  scheduleId: KinMemoryItemId,
  day: string,
  covers?: KinMemoryItemId,
  slot?: string,
) =>
  sql<{ title: string }>`SELECT json_extract(json, '$.checkIn.title') AS title FROM kin_events
    WHERE org_id = ${lane.orgId} AND agent_id = ${lane.agentId} AND tag = 'pulse'
    AND json_extract(json, '$.checkIn.scheduleId') = ${scheduleId} AND state != 'failed'
    AND (json_extract(json, '$.checkIn.day') = ${day}
      OR (json_extract(json, '$.checkIn.day') IS NULL
        AND dedupe_key = ${slot === undefined ? null : `checkin:${scheduleId}:${slot}`}))
    AND (${covers ?? null} IS NULL OR json_extract(json, '$.checkIn.covers') = ${covers ?? null})
    ORDER BY event_id LIMIT 1`;

/** Its slot passed and the other check-in came instead, in the company's zone. */
export const coveredToday = Effect.fn("KinPulse.coveredToday")(function* (input: {
  readonly row: KinSchedule;
  readonly peer: KinSchedule;
  readonly days: ReadonlyArray<number>;
  readonly on: boolean;
  readonly nextRunAt: string | null;
  readonly zone: string;
  readonly now: number;
}) {
  const { row, peer, zone, now } = input;
  if (!input.on) return undefined;
  const day = dayIn(now, zone);
  const weekDay = DateTime.toParts(DateTime.makeZonedUnsafe(now, { timeZone: zone })).weekDay;
  const next = input.nextRunAt === null ? Number.NaN : Date.parse(input.nextRunAt);
  if (!input.days.includes(weekDay) || !(next > now) || dayIn(next, zone) <= day) return undefined;
  const sql = yield* SqlClient.SqlClient;
  const [own] = yield* briefOn(sql, row, row.scheduleId, day);
  if (own !== undefined) return undefined;
  const [first] = yield* briefOn(
    sql,
    row,
    peer.scheduleId,
    day,
    row.covers === peer.scheduleId ? row.scheduleId : undefined,
  );
  return first === undefined ? undefined : { scheduleId: peer.scheduleId, title: first.title };
});

const hasDueToday = Effect.fn("KinPulse.checkInDueToday")(function* (
  orgId: KinOrgId,
  day: string,
  zone: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const shell = yield* KinShell.getForDisplay(orgId);
  const from = startOfDay(day, zone);
  const through = endOfDay(day, zone);
  const rows = yield* sql<{ listId: string }>`SELECT DISTINCT register_id AS "listId"
    FROM kin_records WHERE org_id = ${orgId} AND state IN ('open', 'doing', 'waiting')
      AND (due_at BETWEEN ${from} AND ${through}
        OR (register_id = 'work' AND category = 'meeting' AND date_at BETWEEN ${from} AND ${through}))
    ORDER BY register_id`;
  return rows.some(({ listId }) => {
    const section = sectionOfList(listId);
    return section === null || KinShell.sectionOn(shell, section);
  });
});

/**
 * One check-in at the slot's minute: what the owner hasn't been told and what is new outside.
 * With nothing untold a slot can skip; Run now tells every open fact. `slot`,
 * the host day, keys the event; `day`, the company's, is what the fold and the evening go by.
 */
export const queueCheckIn = Effect.fn("KinPulse.checkIn")(function* (input: {
  readonly orgId: KinOrgId;
  readonly agentId: KinAgentId;
  readonly scheduleId: KinMemoryItemId;
  readonly shape: CheckInShape;
  readonly coverer?: KinSchedule | undefined;
  readonly title: string;
  readonly what: string;
  /** When the native task's run started: the window's start when on time, or a catch-up. */
  readonly dueAt: number;
  /** The time a loose check-in is around ("09:00"); null when it is exact. */
  readonly looseAt: string | null;
  /** A Run now tap: its own slot, at once. */
  readonly manualId?: string | undefined;
  /** The host's zone, which native slots are in. */
  readonly zone: string;
  readonly at: number;
  readonly outside: OutsideRead;
  readonly sumUp?: boolean;
}) {
  const queue = yield* KinEventQueue.KinEventQueue;
  const { orgId, at, shape, coverer } = input;
  // Only open facts: one in hand or set aside is not news, and comes back as news when it ends.
  const read = yield* KinPulse.read({ orgId, at, viewer: { _tag: "owner" }, limit: 200 });
  const facts = read.facts;
  const slot = input.manualId ?? dayIn(input.dueAt, input.zone);
  const dedupeKey = `checkin:${input.scheduleId}:${slot}`;
  const eventId = KinEventId.make(`pulse-${sha(`${orgId}\0${dedupeKey}`).slice(0, 32)}`);
  const sql = yield* SqlClient.SqlClient;
  const company = yield* ownerZone(orgId);
  // The minute is picked in the window as it stands that day, never from a late start: a run
  // that starts after its minute fires at once.
  const minute =
    input.looseAt !== null && input.manualId === undefined
      ? Math.max(
          at,
          looseWindowStartAt(input.dueAt, input.zone, input.looseAt) +
            looseOffsetMs(input.scheduleId, slot, looseSpanMinutes(input.looseAt)),
        )
      : undefined;
  const day = input.manualId === undefined ? dayIn(minute ?? at, company) : undefined;
  const other = coverer?.scheduleId ?? shape.covers;
  if (day !== undefined && other !== null) {
    const [first] = yield* briefOn(
      sql,
      input,
      other,
      day,
      coverer === undefined ? input.scheduleId : undefined,
      slot,
    );
    if (first !== undefined) return { _tag: "folded", into: other } as const;
  }
  // The same slot fired again, as after a restart: its stored event and minute stand.
  const [stored] = yield* sql<{ notBefore: number | null; queuedAt: number }>`
    SELECT not_before AS "notBefore", queued_at AS "queuedAt" FROM kin_events
    WHERE org_id = ${orgId} AND event_id = ${eventId}`;
  if (stored !== undefined)
    return {
      _tag: "duplicate",
      facts: (yield* toldBy(orgId, [eventId])).size,
      outside: input.outside.lines.length,
      notBefore: stored.notBefore ?? stored.queuedAt,
    } as const;
  const [agent] = yield* sql<{ owner: KinPersonId; hours: string | null }>`
    SELECT a.owner_person_id AS owner, p.work_hours_json AS hours
    FROM kin_agents a LEFT JOIN kin_people p ON p.org_id = a.org_id AND p.person_id = a.owner_person_id
    WHERE a.org_id = ${orgId} AND a.agent_id = ${input.agentId} ORDER BY a.agent_id`;
  if (agent === undefined) return { _tag: "nothing_new" } as const;
  const told = { orgId, personId: agent.owner, at, zone: company };
  // Its earlier slots that a hold kept past their own day: this one goes instead, with their news.
  const heldPast =
    day === undefined
      ? []
      : (yield* sql<{
          eventId: string;
          notBefore: number;
          day: string;
          outside: string | null;
          notListed: number | null;
        }>`
          SELECT event_id AS "eventId", not_before AS "notBefore",
            json_extract(json, '$.checkIn.day') AS day, json_extract(json, '$.outside') AS outside,
            json_extract(json, '$.outsideNotListed') AS "notListed"
          FROM kin_events WHERE org_id = ${orgId} AND agent_id = ${input.agentId}
            AND tag = 'pulse' AND state = 'queued' AND not_before IS NOT NULL
            AND json_extract(json, '$.checkIn.scheduleId') = ${input.scheduleId}
            AND json_extract(json, '$.checkIn.day') < ${day}
          ORDER BY event_id`).filter((row) => dayIn(row.notBefore, company) > row.day);
  const theirs = yield* toldBy(
    orgId,
    heldPast.map((row) => row.eventId),
  );
  const outside = [
    ...heldPast.flatMap((row) => Option.getOrElse(decodeLines(row.outside), () => [])),
    ...input.outside.lines,
  ];
  const mailKeys = [...new Set(outside.filter((line) => line.source === "mail").map(outsideKey))];
  const handled = new Set<string>();
  if (mailKeys.length > 0) {
    const [previous] = yield* sql<{ at: number | null }>`
      SELECT MAX(received_at) AS at FROM kin_events
      WHERE org_id = ${orgId} AND tag = 'pulse' AND received_at <= ${at}
        AND event_id != ${eventId} AND json_extract(json, '$.checkIn') IS NOT NULL`;
    for (let start = 0; start < mailKeys.length; start += 500) {
      const done = yield* sql<{ key: string }>`
        SELECT e.dedupe_key AS key FROM kin_events e JOIN kin_wakeups w
          ON w.org_id = e.org_id AND w.wakeup_id = e.wakeup_id
        WHERE e.org_id = ${orgId} AND e.tag = 'pulse' AND e.state = 'done'
          AND e.dedupe_key IN ${sql.in(mailKeys.slice(start, start + 500))}
          AND w.ended_at >= ${previous?.at ?? 0} AND w.ended_at <= ${at}
        ORDER BY e.dedupe_key`;
      for (const row of done) handled.add(row.key);
    }
  }
  const remaining = outside.filter(
    (line) => line.source !== "mail" || !handled.has(outsideKey(line)),
  );
  const matched = yield* matchLines(
    orgId,
    remaining.filter((line) => line.source === "calendar"),
  );
  const byId = new Map(remaining.map((line) => [outsideKey(line), line]));
  for (const { line } of matched) byId.set(outsideKey(line), line);
  const marked = yield* markMailLines(orgId, byId.values(), input.outside.mailThreads);
  for (const line of marked) byId.set(outsideKey(line), line);
  const sent = [...byId.values()]
    .toSorted((a, b) => Number(b.matched !== undefined) - Number(a.matched !== undefined))
    .slice(0, OUTSIDE_CAP);
  const notListed =
    byId.size - sent.length + heldPast.reduce((sum, row) => sum + (row.notListed ?? 0), 0);
  const open =
    input.manualId !== undefined
      ? undefined
      : new Set((yield* untold({ ...told, facts })).map((fact) => fact.key));
  const fresh = facts.filter(
    (fact) => open === undefined || open.has(fact.key) || theirs.has(fact.key),
  );
  // An imported deal's facts wait for the next morning's page: an import is not news by itself.
  const imported =
    shape.brings === "day_ahead" || input.manualId !== undefined
      ? new Set<string>()
      : yield* importedSince(orgId, fresh, startOfDay(dayIn(at, company), company));
  const tell = fresh.filter(
    (fact) => fact.subject.recordId === undefined || !imported.has(fact.subject.recordId),
  );
  const left = yield* leftOpen(orgId, input.agentId, agent.owner);
  const declines = { ...told, replacing: heldPast.map(({ eventId }) => eventId) };
  if (
    tell.length === 0 &&
    sent.length === 0 &&
    left.length === 0 &&
    shape.whenQuiet !== "send" &&
    (yield* openDeclines(declines)).length === 0
  ) {
    const weekDay = DateTime.toParts(
      DateTime.makeZonedUnsafe(minute ?? at, { timeZone: company }),
    ).weekDay;
    const workingDay =
      shape.whenQuiet === "skip_days_off" &&
      (Option.getOrUndefined(decodeHours(agent.hours))?.days ?? WEEKDAYS).includes(weekDay);
    const manualBrief = day === undefined && shape.brings !== "news";
    if (!workingDay && !manualBrief) {
      const due =
        day !== undefined && shape.brings !== "news"
          ? yield* hasDueToday(orgId, day, company)
          : false;
      if (!due && input.sumUp !== true) return { _tag: "nothing_new" } as const;
    }
  }
  // Nobody asked for it: one that lands in the owner's quiet hours waits for them to end.
  const quietUntil =
    input.manualId === undefined
      ? yield* agentQuietUntil(orgId, input.agentId, minute ?? at)
      : undefined;
  const notBefore = quietUntil ?? minute;
  // The evening summary sums up its own day; held past it, it isn't sent.
  if (
    shape.brings === "day_done" &&
    day !== undefined &&
    notBefore !== undefined &&
    dayIn(notBefore, company) !== day
  )
    return { _tag: "past_its_day" } as const;
  const covers =
    coverer !== undefined &&
    day !== undefined &&
    (yield* coverDue(coverer, day, minute ?? at, { host: input.zone, company }))
      ? coverer
      : undefined;
  const figures = shape.weekNumbers || covers?.weekNumbers === 1;
  const queued = yield* sql.withTransaction(
    queue
      .enqueue(
        yield* decodeEvent({
          _tag: "pulse",
          orgId,
          eventId,
          agentId: input.agentId,
          receivedAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
          dedupeKey,
          provenance: { _tag: "system" },
          factKeys: [],
          checkIn: {
            scheduleId: input.scheduleId,
            title: input.title.slice(0, 200),
            what: input.what.slice(0, 2000),
            slot: slot.slice(0, 200),
            brings: shape.brings,
            ...(covers === undefined ? {} : { covers: covers.scheduleId }),
            ...(figures ? { figures: true } : {}),
            ...(day === undefined ? {} : { day }),
          },
          ...(sent.length === 0 ? {} : { outside: sent }),
          ...(notListed > 0 ? { outsideNotListed: notListed } : {}),
        }),
        {
          ...(notBefore === undefined ? {} : { notBefore }),
          ...(day === undefined
            ? {}
            : {
                // From when it first comes due: its minute, or the end of the quiet hours it waits out.
                checkInPause: {
                  until: (notBefore ?? at) + CONVERSATION_HOLD_CAP_MS,
                  ...(shape.brings === "day_done" ? { dayEndsAt: endOfDay(day, company) } : {}),
                },
              }),
        },
      )
      .pipe(
        Effect.tap((result) =>
          result.duplicate
            ? Effect.void
            : readSchedule(sql, orgId, input.scheduleId).pipe(
                Effect.flatMap((schedule) =>
                  itemSource(orgId, input.scheduleId, schedule?.sourceEvent),
                ),
                Effect.flatMap((source) => stampEvent(orgId, eventId, source)),
                Effect.andThen(markTold({ ...told, eventId, facts: tell })),
                Effect.andThen(reserveLeft({ ...told, eventId, holdIds: left })),
                Effect.andThen(reserveDeclines({ ...declines, eventId })),
                Effect.andThen(
                  heldPast.length === 0
                    ? Effect.void
                    : sql`UPDATE kin_events SET state = 'expired' WHERE org_id = ${orgId}
                        AND event_id IN ${sql.in(heldPast.map((row) => row.eventId))}
                        AND state = 'queued'`,
                ),
              ),
        ),
        Effect.map((result) => (result.duplicate ? "duplicate" : "queued")),
        Effect.catchTags({
          KinEventQueueUnknownAgent: () => Effect.succeed("no_agent" as const),
          KinEventQueueRetiredAgent: () => Effect.succeed("no_agent" as const),
        }),
      ),
  );
  return {
    _tag: queued,
    facts: tell.length,
    outside: sent.length,
    notBefore: notBefore ?? at,
  } as const;
});
