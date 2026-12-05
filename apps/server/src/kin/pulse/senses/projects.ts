import { taskAnchors, taskPresent, taskValue } from "../../tasksKey/taskAutomation.ts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { cappedRows } from "./capped.ts";

import { fieldList, parseFields } from "../../work/lists.ts";
import { milestoneRisk, principalOfText, specChangesOf } from "../../work/projectSpine.ts";
import { KIN_OWNER_LEVEL } from "../../work/teamView.ts";
import { daysOverdue, type RecordRow, selectRecords } from "../../work/recordRows.ts";
import { DAY_MS, HOUR_MS, thresholds, toMs } from "../thresholds.ts";
import {
  agentOrOwner,
  dayOf,
  daysText,
  elapsed,
  entryColumns,
  entryJoins,
  entryScope,
  entrySubject,
  holderOf,
  hoursText,
  iso,
  measure,
  type EntryRow,
  type SenseContext,
  type SensedFact,
  whenOf,
} from "./shared.ts";

const OPEN = ["open", "doing", "waiting"];
// The widest heads-up a playbook may set (`playbooks.ts` bounds).
const MILESTONE_WIDEST_MS = 60 * DAY_MS;
// A meeting older than this with no outcome is history, not a follow-up.
const MEETING_LOOKBACK_MS = 14 * DAY_MS;
// A new project gets a day to be planned before its missing plan is a fact.
const PLAN_GRACE_MS = DAY_MS;

const projectFact = (
  ctx: SenseContext,
  row: EntryRow,
  fact: Pick<SensedFact, "sense" | "key" | "since" | "consequence" | "wake"> &
    Partial<Pick<SensedFact, "measure" | "actor" | "yours">>,
): SensedFact => ({
  family: "work",
  subject: entrySubject(row),
  scope: entryScope(row),
  // The main agent keeps the plan honest; it asks the people involved.
  actor: fact.actor ?? agentOrOwner(ctx.chief),
  sensitive: row.sensitive === 1,
  ...fact,
});

/** Who was in a meeting, by name, from its stored people. */
const attendeeNames = (
  fieldsJson: string,
  names: ReadonlyMap<string, string>,
): ReadonlyArray<{ readonly id: string; readonly name: string }> =>
  fieldList(parseFields(fieldsJson), "attendees").flatMap((text) => {
    const who = principalOfText(text);
    if (who === null) return [];
    const id = who._tag === "person" ? who.personId : who.agentId;
    const name = names.get(id);
    return name === undefined ? [] : [{ id, name }];
  });

/** "Meeting with Zoya Sheikh", or to Zoya "Your meeting with Lumen Grove". */
const meetingWho = (
  who: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  client: string | null,
  reader?: string,
) => {
  const others = who.filter((one) => one.id !== reader).map((one) => one.name);
  if (reader === undefined)
    return `Meeting${others.length === 0 ? "" : ` with ${others.join(", ")}`}`;
  const party = others.length > 0 ? others.join(", ") : client;
  return `Your meeting${party === null ? "" : ` with ${party}`}`;
};

/** Milestones, plans, quiet projects, changed specs and meetings: the project spine's facts. */
/**
 * When project `r` or any entry under it last changed; -1 when nothing did. Its own changes and its
 * entries' are read apart, entries first (CROSS JOIN keeps that order): one OR over both made
 * SQLite walk every change in the org once per project.
 */
export const projectLastMoved = (
  sql: SqlClient.SqlClient,
  mode: SenseContext["taskRead"] = "display",
) =>
  sql`MAX(
    COALESCE((SELECT MAX(ch.at) FROM kin_record_changes ch
      WHERE ch.org_id = r.org_id AND ch.record_id = r.record_id), -1),
    COALESCE((SELECT MAX(ch.at) FROM kin_records t
      CROSS JOIN kin_record_changes ch ON ch.org_id = t.org_id AND ch.record_id = t.record_id
      WHERE t.org_id = r.org_id AND t.project_id = r.record_id
        AND ${taskPresent(mode, sql, sql`t`)}), -1))`;

export const projectSenses = Effect.fn("KinPulse.projectSenses")(function* (ctx: SenseContext) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, at } = ctx;
  const facts: Array<SensedFact> = [];
  const limits = yield* thresholds(orgId);
  const headsUp = limits("milestone_heads_up_days");
  const followUp = limits("meeting_follow_up_hours");
  const soon = limits("due_soon_hours");

  const mode = ctx.taskRead ?? "display";
  const anchoredOpen = yield* taskAnchors(
    sql,
    sql`r.record_id`,
    ctx.automation?.openProjects ?? [],
  );
  const openWork = sql`EXISTS (SELECT 1 FROM kin_records t WHERE t.org_id = r.org_id
    AND t.project_id = r.record_id AND t.register_id IN ('milestones', 'work')
    AND ${taskPresent(mode === "before" ? "wake" : mode, sql, sql`t`)}
    AND t.state IN ${sql.in(OPEN)})`;
  const taskState = taskValue(mode, sql, sql`t`, "state");
  // milestone_late and milestone_at_risk: the spine's own rule, on open milestones of open projects.
  const milestones = yield* cappedRows<EntryRow>(
    ctx,
    facts,
    {
      sense: "milestone_late",
      plural: "milestones",
      access: "work",
    },
    sql`SELECT ${entryColumns(sql)} FROM ${entryJoins(sql)}
    WHERE r.org_id = ${orgId} AND r.register_id = 'milestones' AND r.state = 'open'
      AND r.due_at IS NOT NULL AND r.due_at <= ${at + MILESTONE_WIDEST_MS}
      AND (p.record_id IS NULL OR p.state = 'open')
    ORDER BY r.due_at, r.key`,
  );
  const tasks =
    milestones.length === 0
      ? []
      : yield* sql<{ milestone: string; state: string; dueAt: number | null }>`SELECT
          json_extract(fields_json, '$.milestone') AS milestone, ${taskState} AS state, ${taskValue(mode, sql, sql`t`, "due_at")} AS "dueAt"
        FROM kin_records t WHERE org_id = ${orgId} AND register_id = 'work' AND ${taskPresent(mode, sql, sql`t`)}
          AND json_extract(fields_json, '$.milestone') IN ${sql.in(milestones.map((row) => row.key))}
          AND ${taskState} <> 'dropped'
        ORDER BY key`;
  for (const row of milestones) {
    const mine = tasks
      .filter((task) => task.milestone === row.key)
      .map((task) => ({ dueAt: task.dueAt, open: OPEN.includes(task.state) }));
    const risk = milestoneRisk({
      state: "open",
      dueAt: row.dueAt,
      now: at,
      headsUpDays: headsUp.value,
      tasks: mine,
    });
    const due = row.dueAt!;
    const left = mine.filter((task) => task.open).length;
    const late = mine.filter((task) => task.open && task.dueAt !== null && task.dueAt < at).length;
    const progress = `${mine.length - left} of ${mine.length} tasks done${late === 0 ? "" : `, ${late} late`}`;
    if (risk.late)
      facts.push(
        projectFact(ctx, row, {
          sense: "milestone_late",
          key: `milestone_late:${row.key}:due=${due}`,
          since: iso(due),
          consequence: `Milestone was due ${dayOf(ctx, due)}, ${daysText(Math.max(1, daysOverdue(due, at, ctx.zone)))} ago; ${progress}.`,
          wake: "sweep",
        }),
      );
    else if (risk.atRisk)
      facts.push(
        projectFact(ctx, row, {
          sense: "milestone_at_risk",
          key: `milestone_at_risk:${row.key}:due=${due}`,
          since: iso(due - toMs(headsUp)),
          measure: measure(elapsed(at, due, "days"), headsUp),
          consequence: `Milestone due ${dayOf(ctx, due)}; ${progress}, and some of its open tasks are late or due after it.`,
          wake: "sweep",
        }),
      );
  }

  // project_no_plan: an open project past its first day with no milestones and no open tasks.
  const unplanned = yield* cappedRows<EntryRow & { billing: string | null }>(
    ctx,
    facts,
    {
      sense: "project_no_plan",
      plural: "projects without a plan",
      access: "owner",
    },
    sql`SELECT ${entryColumns(sql)},
      json_extract(r.fields_json, '$.billing') AS billing
    FROM ${entryJoins(sql)}
    WHERE r.org_id = ${orgId} AND r.register_id = 'projects' AND r.state = 'open'
      AND NOT ${anchoredOpen} AND r.created_at <= ${at - PLAN_GRACE_MS}
      AND NOT ${openWork}
    ORDER BY r.created_at, r.key`,
  );
  for (const row of unplanned) {
    // A retainer runs on its renewals, not a plan.
    if (row.billing === "retainer") continue;
    facts.push(
      projectFact(
        ctx,
        { ...row, projectKey: row.key, projectTitle: row.title },
        {
          sense: "project_no_plan",
          key: `project_no_plan:${row.key}`,
          since: iso(row.createdAt + PLAN_GRACE_MS),
          consequence: `Open for ${daysText(elapsed(row.createdAt, at, "days"))} with no milestones and no open tasks.`,
          wake: "brief",
        },
      ),
    );
  }

  // project_quiet: an open project with work on it and nothing changed for the threshold.
  const quiet = yield* cappedRows<EntryRow & { lastAt: number }>(
    ctx,
    facts,
    {
      sense: "project_quiet",
      plural: "quiet projects",
      access: "owner",
    },
    sql`SELECT * FROM (
    SELECT ${entryColumns(sql)},
      ${
        mode === "before"
          ? sql`MAX(${projectLastMoved(sql, "wake")}, COALESCE(prior.at, -1))`
          : projectLastMoved(sql, mode)
      } AS "lastAt"
    FROM ${entryJoins(sql)}
    ${
      mode === "before"
        ? sql`LEFT JOIN (SELECT json_extract(task_automation_hold, '$.before.project_id') AS id,
        MAX(json_extract(task_automation_hold, '$.before.updated_at')) AS at
      FROM kin_records WHERE org_id = ${orgId} AND register_id = 'work'
        AND task_automation_hold IS NOT NULL GROUP BY id) prior ON prior.id = r.record_id`
        : sql``
    }
    WHERE r.org_id = ${orgId} AND r.register_id = 'projects' AND r.state = 'open'
      AND (${openWork} ${mode === "before" ? sql`OR ${anchoredOpen}` : sql``}))
    WHERE "lastAt" >= 0 AND "lastAt" <= ${at - DAY_MS}
    ORDER BY "lastAt", key`,
  );
  for (const row of quiet) {
    const limit = limits("project_quiet_days", row.clientId ?? undefined);
    if (row.lastAt > at - toMs(limit)) continue;
    const days = elapsed(row.lastAt, at, "days");
    facts.push(
      projectFact(
        ctx,
        { ...row, projectKey: row.key, projectTitle: row.title },
        {
          sense: "project_quiet",
          key: `project_quiet:${row.key}:last=${row.lastAt}`,
          since: iso(row.lastAt + toMs(limit)),
          measure: measure(days, limit),
          consequence: `Nothing on it or its tasks has moved for ${daysText(days)}.`,
          wake: "sweep",
        },
      ),
    );
  }

  // spec_changed: an open task written from a doc section that reads differently now.
  const anchored = yield* cappedRows<RecordRow>(
    ctx,
    facts,
    {
      sense: "spec_changed",
      plural: "tasks with a linked spec",
      access: "work",
    },
    sql`${selectRecords(sql, undefined, false)}
    WHERE r.org_id = ${orgId} AND r.register_id = 'work' AND ${taskPresent(mode, sql, sql`r`)} AND ${taskValue(mode, sql, sql`r`, "state")} IN ${sql.in(OPEN)}
      AND json_extract(r.fields_json, '$.fromDoc') IS NOT NULL AND r.updated_at <= ${at}
    ORDER BY r.key`,
  );
  const changed = yield* specChangesOf(orgId, anchored, KIN_OWNER_LEVEL);
  if (changed.length > 0) {
    const rows = yield* sql<EntryRow & { hash: string | null }>`SELECT ${entryColumns(sql)},
        json_extract(r.fields_json, '$.fromHash') AS hash
      FROM ${entryJoins(sql)}
      WHERE r.org_id = ${orgId} AND r.record_id IN ${sql.in(changed.map((one) => one.record.recordId))}
      ORDER BY r.key`;
    for (const one of changed) {
      const row = rows.find((candidate) => candidate.recordId === one.record.recordId);
      if (row === undefined) continue;
      facts.push(
        projectFact(ctx, row, {
          sense: "spec_changed",
          // A re-anchored task stores the new hash: a new episode, or none.
          key: `spec_changed:${row.key}:${one.section}:${row.hash ?? ""}`,
          since: iso(row.updatedAt),
          consequence: `${one.doc.key} ${one.doc.title} § ${one.section} ${one.gone ? "is gone" : "changed"} since this task was written from it.`,
          actor: holderOf(ctx, row),
          wake: "sweep",
        }),
      );
    }
  }

  // meeting_passed and meeting_soon: meetings with no outcome noted, by their time.
  const meetings = yield* cappedRows<EntryRow & { fieldsJson: string }>(
    ctx,
    facts,
    {
      sense: "meeting_soon",
      plural: "meetings with no outcome noted",
      access: "meeting",
    },
    sql`SELECT ${entryColumns(sql)},
      r.fields_json AS "fieldsJson"
    FROM ${entryJoins(sql)}
    WHERE r.org_id = ${orgId} AND r.register_id = 'work' AND ${taskPresent(mode, sql, sql`r`)} AND r.category = 'meeting'
      AND ${taskValue(mode, sql, sql`r`, "state")} IN ${sql.in(OPEN)} AND r.date_at IS NOT NULL
      AND r.date_at > ${at - MEETING_LOOKBACK_MS} AND r.date_at <= ${at + toMs(soon)}
    ORDER BY r.date_at, r.key`,
  );
  if (meetings.length > 0) {
    const names = new Map(
      (yield* sql<{ id: string; name: string }>`SELECT person_id AS id, display_name AS name
        FROM kin_people WHERE org_id = ${orgId}
        UNION ALL SELECT agent_id AS id, display_name AS name
        FROM kin_agents WHERE org_id = ${orgId}
        ORDER BY id`).map((one) => [one.id, one.name]),
    );
    for (const row of meetings) {
      const time = row.dateAt!;
      const who = attendeeNames(row.fieldsJson, names);
      const attended = (reader: string) => who.some((one) => one.id === reader);
      if (time <= at - toMs(followUp)) {
        const hours = elapsed(time, at, "hours");
        const when = ` was ${hours < 48 ? `${hoursText(hours)} ago` : `on ${whenOf(ctx, time)}`}, and no outcome is noted.`;
        const rest = `${when} Ask how it went, then add the outcome and any action items to it.`;
        const own = `${when} How did it go? Add the outcome and any action items to it.`;
        facts.push(
          projectFact(ctx, row, {
            sense: "meeting_passed",
            key: `meeting_passed:${row.key}:at=${time}`,
            since: iso(time + toMs(followUp)),
            measure: measure(hours, followUp),
            consequence: `${meetingWho(who, null)}${rest}`,
            yours: (reader) =>
              attended(reader) ? `${meetingWho(who, row.clientTitle, reader)}${own}` : undefined,
            wake: "sweep",
          }),
        );
      } else if (time > at) {
        const hours = Math.max(0, Math.floor((time - at) / HOUR_MS));
        const rest = ` ${whenOf(ctx, time)}, in ${hours < 1 ? "under an hour" : hoursText(hours)}.`;
        facts.push(
          projectFact(ctx, row, {
            sense: "meeting_soon",
            key: `meeting_soon:${row.key}:at=${time}`,
            since: iso(time - toMs(soon)),
            measure: measure(hours, soon),
            consequence: `${meetingWho(who, null)}${rest}`,
            yours: (reader) =>
              attended(reader) ? `${meetingWho(who, row.clientTitle, reader)}${rest}` : undefined,
            wake: "brief",
          }),
        );
      }
    }
  }
  return facts;
});
