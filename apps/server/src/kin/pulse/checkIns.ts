import {
  KinAgentId,
  KinChatError,
  KinChatId,
  KinMemoryItemId,
  type KinBriefSaveInput,
  type KinBriefKind,
  type KinCheckInActInput,
  type KinCheckInSaveInput,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { PersonIdentity } from "../chat/KinIdentity.ts";
import * as KinSchedules from "../triggers/kinSchedules.ts";
import { validZone } from "../triggers/quietHold.ts";
import { setWeeklyPipeline, weeklyPipelineOf } from "../work/dealStages.ts";
import { theOwner, viewerOf } from "../work/ownerWork.ts";
import { ownerZone } from "../work/recordRows.ts";
import { coveredToday } from "./checkIn.ts";
import { onHostClock } from "./checkInSeeds.ts";
import { morningJson, morningOf, pageReaders } from "./personMorning.ts";

/**
 * Check-ins as Kin Settings shows them, in the owner's time. Run now, off, on and remove are taps
 * the schedules' next pass applies, as a card's are; a new time or a new check-in saves the task now.
 */

const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
const unread = <A, R>(self: Effect.Effect<A, KinChatError | SqlError.SqlError, R>) =>
  Effect.mapError(self, (error) =>
    error._tag === "SqlError"
      ? new KinChatError({ reason: "unavailable", message: "Check-ins are unavailable." })
      : error,
  );

const leadsOf = (sql: SqlClient.SqlClient, orgId: KinOrgId) =>
  sql<{ agentId: string; name: string; chatId: string }>`SELECT l.agent_id AS "agentId",
      l.name, l.owner_chat_id AS "chatId"
    FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      AND a.role = 'lead' AND a.retired_at IS NULL
    WHERE l.org_id = ${orgId} ORDER BY a.created_at, l.agent_id`;

const peersOf = (rows: ReadonlyArray<KinSchedules.KinSchedule>) => {
  const live = rows.filter((row) => row.checkIn === 1 && row.deletedAt === null);
  return {
    live,
    byId: new Map(live.map((row) => [row.scheduleId, row])),
    byCovered: new Map(
      live.flatMap((row) => (row.covers === null ? [] : [[row.covers, row] as const])),
    ),
  };
};

const coverage = Effect.fn("KinCheckIns.coverage")(function* (
  row: KinSchedules.KinSchedule,
  peers: ReturnType<typeof peersOf>,
  clock: Omit<Parameters<typeof coveredToday>[0], "row" | "peer">,
) {
  const coverer = peers.byCovered.get(row.scheduleId);
  const peer = row.covers === null ? coverer : peers.byId.get(row.covers);
  if (peer === undefined || peer.agentId !== row.agentId) return {};
  const sql = yield* SqlClient.SqlClient;
  const task =
    coverer === undefined ? undefined : yield* KinSchedules.readNativeTask(sql, coverer.taskId);
  const covered = yield* coveredToday({ row, peer, ...clock });
  const legacy =
    covered === undefined
      ? undefined
      : peer.weekNumbers === 1
        ? ("weekly" as const)
        : row.covers === peer.scheduleId && peer.brings === "day_ahead"
          ? ("morning" as const)
          : undefined;
  return {
    ...(task === undefined || coverer === undefined
      ? {}
      : {
          coveredBy: { scheduleId: coverer.scheduleId, title: task.title },
        }),
    ...(covered === undefined ? {} : { coveredTodayBy: covered.title }),
    ...(legacy === undefined ? {} : { coveredToday: legacy }),
  };
});

const read = Effect.fn("KinCheckIns.read")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  const zone = yield* ownerZone(orgId);
  const now = yield* Clock.currentTimeMillis;
  const host = KinSchedules.hostTimeZone();
  const leads = yield* leadsOf(sql, orgId);
  const peers = peersOf(yield* KinSchedules.listSchedules(sql, orgId));
  const pipeline = yield* weeklyPipelineOf(orgId);
  const checkIns = [];
  for (const row of peers.live) {
    const task = yield* KinSchedules.readNativeTask(sql, row.taskId);
    const every = task === undefined ? undefined : KinSchedules.everyOf(task, row.looseAt);
    if (task === undefined || every === undefined) continue;
    const own = onHostClock(every.at, every.days, host, zone, now);
    const on = (row.pendingEnabled ?? task.enabled) === 1;
    const lead = leads.find((lead) => lead.agentId === row.agentId);
    checkIns.push({
      scheduleId: row.scheduleId,
      title: task.title,
      what: task.prompt,
      agentId: row.agentId,
      agentName: lead?.name ?? "A retired agent",
      agentGone: lead === undefined,
      at: own.at,
      days: own.days,
      around: KinSchedules.isAround(task, row.looseAt),
      on,
      runNowPending: row.runNowAt !== null,
      brings: row.brings,
      weekNumbers: row.weekNumbers === 1,
      whenQuiet: row.whenQuiet,
      ...(row.covers === null ? {} : { covers: row.covers }),
      ...(yield* coverage(row, peers, {
        days: own.days,
        on,
        nextRunAt: task.nextRunAt,
        zone,
        now,
      })),
      ...(row.weekNumbers === 1 ? { numbers: pipeline ? ["pipeline" as const] : [] } : {}),
    });
  }
  return {
    zone,
    checkIns: checkIns.toSorted((a, b) => a.at.localeCompare(b.at)),
    agents: leads.map((lead) => ({ agentId: KinAgentId.make(lead.agentId), name: lead.name })),
  };
});

export const list = Effect.fn("KinCheckIns.list")(function* (
  people: ReadonlyArray<PersonIdentity>,
  orgId: KinOrgId,
) {
  yield* theOwner(people, orgId);
  return yield* read(orgId);
}, unread);

export const save = Effect.fn("KinCheckIns.save")(function* (
  people: ReadonlyArray<PersonIdentity>,
  input: KinCheckInSaveInput,
) {
  const person = yield* theOwner(people, input.orgId);
  const sql = yield* SqlClient.SqlClient;
  const schedules = yield* KinSchedules.KinSchedules;
  const now = yield* Clock.currentTimeMillis;
  const zone = yield* ownerZone(input.orgId);
  const every = onHostClock(input.at, input.days, zone, KinSchedules.hostTimeZone(), now);
  const existing =
    input.scheduleId === undefined
      ? undefined
      : yield* KinSchedules.readSchedule(sql, input.orgId, input.scheduleId);
  if (input.scheduleId !== undefined) {
    if (existing === undefined || existing.deletedAt !== null || existing.checkIn !== 1)
      return yield* invalid("That check-in is gone. Reopen Settings to see the current list.");
  }
  const lead = (yield* leadsOf(sql, input.orgId)).find((row) => row.agentId === input.agentId);
  if (lead === undefined) return yield* invalid("That agent isn't working here any more.");
  yield* schedules.save({
    orgId: input.orgId,
    agentId: KinAgentId.make(lead.agentId),
    scheduleId:
      existing?.scheduleId ??
      KinMemoryItemId.make(`checkin-${now.toString(36)}-${person.personId}`),
    existing: existing !== undefined,
    expectedAgentId: existing?.agentId,
    chatId: existing?.agentId === input.agentId ? existing.chatId : KinChatId.make(lead.chatId),
    // Not the seed's: it keeps the owner's time it was set at (`followOwnerZone`).
    sourceEvent: `kin-settings:check-ins:${input.orgId}`,
    saidBy: person.personId,
    title: input.title,
    prompt: input.what,
    every,
    ownerTime: { at: input.at, days: input.days.toSorted((a, b) => a - b) },
    // Seeded ones run somewhere around their time; a new one too, so they don't all land at once.
    around: existing === undefined || existing.looseAt !== null,
    checkIn: true,
    ...(input.brings === undefined ? {} : { brings: input.brings }),
    ...(input.weekNumbers === undefined ? {} : { weekNumbers: input.weekNumbers }),
    ...(input.whenQuiet === undefined ? {} : { whenQuiet: input.whenQuiet }),
    ...(input.covers === undefined ? {} : { covers: input.covers }),
    now,
  });
  return yield* read(input.orgId);
}, unread);

export const act = Effect.fn("KinCheckIns.act")(function* (
  people: ReadonlyArray<PersonIdentity>,
  input: KinCheckInActInput,
) {
  yield* theOwner(people, input.orgId);
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const row = yield* KinSchedules.readSchedule(sql, input.orgId, input.scheduleId);
      if (row === undefined || row.deletedAt !== null || row.checkIn !== 1)
        return yield* invalid("That check-in is gone. Reopen Settings to see the current list.");
      const where = sql`task_id = ${row.taskId} AND deleted_at IS NULL`;
      switch (input.action) {
        case "run_now":
          yield* sql`UPDATE kin_schedules SET run_now_at = ${now}, updated_at = ${now}
        WHERE ${where} AND run_now_at IS NULL`;
          break;
        case "turn_off":
        case "turn_on":
          if (
            input.action === "turn_on" &&
            !(yield* leadsOf(sql, input.orgId)).some((lead) => lead.agentId === row.agentId)
          )
            return yield* invalid("Its agent was removed. Pick another agent first.");
          yield* sql`UPDATE kin_schedules SET pending_enabled = ${input.action === "turn_on" ? 1 : 0},
        updated_at = ${now} WHERE ${where}`;
          break;
        case "remove":
          yield* KinSchedules.removeSchedule(sql, input.orgId, row.scheduleId, now);
          break;
        case "numbers_on":
        case "numbers_off":
          if (row.weekNumbers !== 1)
            return yield* invalid("Only a check-in that adds the week's numbers has the pipeline.");
          yield* setWeeklyPipeline(input.orgId, input.action === "numbers_on", now);
          break;
      }
    }),
  );
  return yield* read(input.orgId);
}, unread);

/** This person's own morning page, as Settings shows it, in their zone; none for who gets none. */
const pageOf = Effect.fn("KinBriefs.page")(function* (orgId: KinOrgId, personId: string) {
  const [reader] = yield* pageReaders(orgId, personId);
  if (reader === undefined) return undefined;
  const { at, days, on } = morningOf(reader.hours, reader.morning);
  return {
    zone: validZone(reader.zone) ?? (yield* ownerZone(orgId)),
    brief: { kind: "morning" as const, at, days: [...days], around: false, on, page: true },
  };
});

/**
 * The check-ins this person receives, as their briefs: those whose agent posts to them.
 * The same rows the chat moves (`kin_schedule` with replaces) and Check-ins lists. Whoever gets
 * none of those may get Kin's own morning page instead (`pageReaders`), listed as its morning one.
 */
const briefsOf = Effect.fn("KinBriefs.read")(function* (orgId: KinOrgId, personId: string) {
  const sql = yield* SqlClient.SqlClient;
  const zone = yield* ownerZone(orgId);
  const now = yield* Clock.currentTimeMillis;
  const host = KinSchedules.hostTimeZone();
  const peers = peersOf(yield* KinSchedules.listSchedules(sql, orgId));
  const agents = new Set(
    (yield* sql<{ id: string }>`SELECT agent_id AS id FROM kin_agents
    WHERE org_id = ${orgId} AND owner_person_id = ${personId} AND retired_at IS NULL`).map(
      ({ id }) => id,
    ),
  );
  const briefs = [];
  for (const row of peers.live) {
    if (row.weekNumbers === 1 || !agents.has(row.agentId)) continue;
    const kind: KinBriefKind =
      row.brings === "day_ahead" ? "morning" : row.brings === "day_done" ? "evening" : "afternoon";
    const task = yield* KinSchedules.readNativeTask(sql, row.taskId);
    const every = task === undefined ? undefined : KinSchedules.everyOf(task, row.looseAt);
    if (task === undefined || every === undefined) continue;
    const own = onHostClock(every.at, every.days, host, zone, now);
    const on = (row.pendingEnabled ?? task.enabled) === 1;
    const { coveredToday: legacy } = yield* coverage(row, peers, {
      days: own.days,
      on,
      nextRunAt: task.nextRunAt,
      zone,
      now,
    });
    briefs.push({
      kind,
      at: own.at,
      days: own.days,
      around: KinSchedules.isAround(task, row.looseAt),
      on,
      coveredToday: legacy,
      row,
      task,
    });
  }
  const order = { morning: 0, afternoon: 1, evening: 2 };
  return {
    zone,
    briefs: briefs.toSorted((a, b) => order[a.kind] - order[b.kind] || a.at.localeCompare(b.at)),
  };
});
const shown = Effect.fn("KinBriefs.shown")(function* (orgId: KinOrgId, personId: string) {
  const read = yield* briefsOf(orgId, personId);
  const page = read.briefs.length === 0 ? yield* pageOf(orgId, personId) : undefined;
  if (page !== undefined) return { zone: page.zone, briefs: [page.brief] };
  return {
    zone: read.zone,
    briefs: read.briefs.map(({ kind, at, days, around, on, coveredToday, row, task }) => ({
      kind,
      scheduleId: row.scheduleId,
      title: task.title,
      at,
      days,
      around,
      on,
      ...(coveredToday === undefined ? {} : { coveredToday }),
    })),
  };
});

export const briefs = Effect.fn("KinBriefs.list")(function* (
  people: ReadonlyArray<PersonIdentity>,
  orgId: KinOrgId,
) {
  const { person } = yield* viewerOf(people, orgId);
  return yield* shown(orgId, person.personId);
}, unread);

/**
 * A new time or days saves the task now, and only those: how it fires and its wording, approved
 * or waiting for a confirm, stay. On and off are taps the schedules' next pass applies. Only what
 * the person changed is taken, onto the brief as it is now, so an old form puts nothing back.
 */
export const saveBrief = Effect.fn("KinBriefs.save")(function* (
  people: ReadonlyArray<PersonIdentity>,
  input: KinBriefSaveInput,
) {
  const { person } = yield* viewerOf(people, input.orgId);
  const own = (yield* briefsOf(input.orgId, person.personId)).briefs;
  const page =
    input.scheduleId === undefined && own.length === 0 && input.kind === "morning"
      ? yield* pageOf(input.orgId, person.personId)
      : undefined;
  const brief =
    page?.brief ??
    own.find((one) =>
      input.scheduleId === undefined
        ? one.kind === input.kind
        : one.row.scheduleId === input.scheduleId,
    );
  if (brief === undefined)
    return yield* new KinChatError({
      reason: "not_allowed",
      message: "That brief isn't yours to change.",
    });
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const taken = (field: "at" | "days" | "on") =>
    input.changed === undefined || input.changed.includes(field);
  const at = taken("at") ? input.at : brief.at;
  const days = taken("days") ? input.days.toSorted((a, b) => a - b) : brief.days;
  const on = taken("on") ? input.on : brief.on;
  if (!("row" in brief)) {
    // From now on: a time already past today, or a page already sent today, waits for the next one.
    if (at !== brief.at || days.join() !== brief.days.join() || on !== brief.on)
      yield* sql`UPDATE kin_people SET morning_json = ${morningJson({ at, days, on, since: now })}
        WHERE org_id = ${input.orgId} AND person_id = ${person.personId}`;
    return yield* shown(input.orgId, person.personId);
  }
  const { row, task } = brief;
  if (at !== brief.at || days.join() !== brief.days.join()) {
    const schedules = yield* KinSchedules.KinSchedules;
    const zone = yield* ownerZone(input.orgId);
    yield* schedules.save({
      orgId: input.orgId,
      agentId: row.agentId,
      scheduleId: row.scheduleId,
      existing: true,
      expectedAgentId: row.agentId,
      chatId: row.chatId,
      // Not the seed's: it keeps the owner's time it was set at (`followOwnerZone`).
      sourceEvent: `kin-settings:briefs:${input.orgId}`,
      saidBy: person.personId,
      title: task.title,
      prompt: task.prompt,
      every: onHostClock(at, days, zone, KinSchedules.hostTimeZone(), now),
      ownerTime: { at, days },
      // As it fires now: one made exact on T3's screen stays exact.
      around: brief.around,
      checkIn: true,
      keepWording: true,
      now,
    });
  }
  if (on !== brief.on) {
    const [updated] =
      yield* sql`UPDATE kin_schedules SET pending_enabled = ${on ? 1 : 0}, updated_at = ${now}
      WHERE task_id = ${row.taskId} AND deleted_at IS NULL AND check_in = 1 AND week_numbers = 0
        AND agent_id = ${row.agentId} AND EXISTS (SELECT 1 FROM kin_agents a
          WHERE a.org_id = kin_schedules.org_id AND a.agent_id = kin_schedules.agent_id
            AND a.owner_person_id = ${person.personId} AND a.retired_at IS NULL)
      RETURNING task_id`;
    if (updated === undefined) return yield* invalid("That brief isn't yours to change.");
  }
  return yield* shown(input.orgId, person.personId);
}, unread);
