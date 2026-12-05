import type { KinOrgId, KinPulseFact } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

export const TASKS_ONLY_SUBJECT = "kin-coding-agent-tasks";

export const throughTasksOnly = (sql: SqlClient.SqlClient, key: Fragment) =>
  sql`EXISTS (SELECT 1 FROM auth_sessions narrow
    WHERE narrow.session_id = ${key} AND narrow.subject = ${TASKS_ONLY_SUBJECT})`;

const narrowChanges = (sql: SqlClient.SqlClient) =>
  sql`c.coding_agent_key IS NOT NULL AND ${throughTasksOnly(sql, sql`c.coding_agent_key`)}`;

const hasNarrowKey = (sql: SqlClient.SqlClient, org: Fragment) =>
  sql`EXISTS (SELECT 1 FROM kin_tasks_keys k WHERE k.org_id = ${org}
    AND ${throughTasksOnly(sql, sql`k.session_id`)})`;

// Detaching a task can leave its former project or client without a next step.
const relatedTaskTouched = (sql: SqlClient.SqlClient) =>
  sql`${hasNarrowKey(sql, sql`s.org_id`)} AND EXISTS (
      SELECT 1 FROM kin_records w JOIN kin_record_changes c
        ON c.org_id = w.org_id AND c.record_id = w.record_id
      WHERE w.org_id = s.org_id AND w.register_id = 'work' AND ${narrowChanges(sql)}
        AND (w.project_id = s.record_id OR w.party_id = s.record_id
          OR (s.register_id = 'milestones' AND json_extract(w.fields_json, '$.milestone') = s.key)
          OR EXISTS (SELECT 1 FROM kin_record_links l
            WHERE l.org_id = w.org_id AND l.kind = 'record'
              AND l.record_id = w.record_id AND l.target = s.record_id)
          OR (s.register_id IN ('projects', 'clients') AND EXISTS (
            SELECT 1 FROM json_each(c.fields_json) f
            WHERE json_extract(f.value, '$.field') IN ('project', 'party')
              AND json_extract(f.value, '$.from') = s.key))
        )
    )`;

/** Task data is not authority for its own wake or an automatic wake derived from that task. */
export const automationTouched = (sql: SqlClient.SqlClient, org: Fragment, subject: Fragment) =>
  sql`EXISTS (SELECT 1 FROM kin_records s WHERE s.org_id = ${org} AND s.record_id = ${subject}
    AND CASE
      WHEN s.register_id = 'work' THEN EXISTS (
        SELECT 1 FROM kin_record_changes c
        WHERE c.org_id = s.org_id AND c.record_id = s.record_id AND ${narrowChanges(sql)}
      )
      WHEN s.register_id IN ('projects', 'clients', 'deals', 'milestones') THEN ${relatedTaskTouched(sql)}
      ELSE 0
    END)`;

export const hasAutomationTouch = Effect.fn("KinTasksKey.hasAutomationTouch")(function* (
  orgId: KinOrgId,
  subject: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [hit] =
    yield* sql`SELECT 1 WHERE ${automationTouched(sql, sql`${orgId}`, sql`${subject}`)}`;
  return hit !== undefined;
});

// An overflow counter has no source row. It can still be shown, but can't authorize a wake.
export const blockedFact = (
  sql: SqlClient.SqlClient,
  org: Fragment,
  subject: Fragment,
  sense: Fragment,
) =>
  sql`CASE WHEN ${sense} = 'sense_overflow' THEN ${hasNarrowKey(sql, org)}
    ELSE ${automationTouched(sql, org, subject)} END`;

export const isBlockedFact = Effect.fn("KinTasksKey.isBlockedFact")(function* (
  orgId: KinOrgId,
  fact: Pick<KinPulseFact, "sense" | "subject">,
) {
  if (fact.sense !== "sense_overflow" && fact.subject.recordId === undefined) return false;
  const sql = yield* SqlClient.SqlClient;
  const [hit] = yield* sql`SELECT 1 WHERE ${blockedFact(
    sql,
    sql`${orgId}`,
    sql`${fact.subject.recordId ?? null}`,
    sql`${fact.sense}`,
  )}`;
  return hit !== undefined;
});
