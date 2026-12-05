import type { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Fragment } from "effect/sql/Statement";

export const TASKS_ONLY_SUBJECT = "kin-coding-agent-tasks";

export const throughTasksOnly = (sql: SqlClient.SqlClient, key: Fragment) =>
  sql`EXISTS (SELECT 1 FROM auth_sessions narrow
    WHERE narrow.session_id = ${key} AND narrow.subject = ${TASKS_ONLY_SUBJECT})`;

export const taskHeld = (sql: SqlClient.SqlClient, org: Fragment, subject: Fragment) =>
  sql`EXISTS (SELECT 1 FROM kin_records t WHERE t.org_id = ${org} AND t.record_id = ${subject}
    AND t.task_automation_hold IS NOT NULL)`;

export const writeTaskHold = Effect.fn("KinTasksKey.writeTaskHold")(function* (
  orgId: KinOrgId,
  recordId: string,
  actor: string,
  key: string | undefined,
  created = false,
) {
  if (key === undefined && actor !== "person") return;
  const sql = yield* SqlClient.SqlClient;
  // The last authorized task state can veto an absence claim, but it cannot authorize a wake.
  const before = created
    ? sql`json_object()`
    : sql`json_object('before', json_object(
        'title', title, 'state', state, 'project_id', project_id, 'party_id', party_id, 'due_at', due_at,
        'closed_at', closed_at, 'updated_at', updated_at, 'owner_id', owner_id, 'owner_kind', owner_kind))`;
  if (
    key !== undefined &&
    (yield* sql`SELECT 1 WHERE ${throughTasksOnly(sql, sql`${key}`)}`).length > 0
  )
    yield* sql`UPDATE kin_records SET task_automation_hold =
        json_set(COALESCE(task_automation_hold, ${before}), '$.session', ${key})
      WHERE org_id = ${orgId} AND record_id = ${recordId} AND register_id = 'work'`;
  else if (actor === "person" || key !== undefined)
    yield* sql`UPDATE kin_records SET task_automation_hold = NULL
      WHERE org_id = ${orgId} AND record_id = ${recordId} AND task_automation_hold IS NOT NULL`;
});

export const heldTasks = Effect.fn("KinTasksKey.heldTasks")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    recordId: string;
    projectId: string | null;
    partyId: string | null;
  }>`SELECT record_id AS "recordId",
      CASE WHEN json_extract(task_automation_hold, '$.before.state') IN ('open', 'doing', 'waiting')
        THEN json_extract(task_automation_hold, '$.before.project_id') END AS "projectId",
      CASE WHEN side = 'ours' AND json_extract(task_automation_hold, '$.before.state') IN ('open', 'doing', 'waiting')
        THEN json_extract(task_automation_hold, '$.before.party_id') END AS "partyId"
    FROM kin_records WHERE org_id = ${orgId} AND register_id = 'work'
      AND task_automation_hold IS NOT NULL ORDER BY record_id`;
});

const encodeAnchors = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export const taskAnchors = (
  sql: SqlClient.SqlClient,
  recordId: Fragment,
  ids: ReadonlyArray<string>,
) =>
  ids.length === 0
    ? Effect.succeed(sql`0`)
    : encodeAnchors(ids).pipe(
        Effect.orDie,
        Effect.map((json) => sql`${recordId} IN (SELECT value FROM json_each(${json}))`),
      );

export type TaskRead = "display" | "wake" | "before";

export const taskPresent = (mode: TaskRead, sql: SqlClient.SqlClient, alias: Fragment) => {
  if (mode === "display") return sql`1`;
  return mode === "wake"
    ? sql`${alias}.task_automation_hold IS NULL`
    : sql`(${alias}.task_automation_hold IS NULL OR json_type(${alias}.task_automation_hold, '$.before') = 'object')`;
};

export const taskValue = (
  mode: TaskRead,
  sql: SqlClient.SqlClient,
  alias: Fragment,
  column:
    | "title"
    | "state"
    | "project_id"
    | "party_id"
    | "due_at"
    | "closed_at"
    | "updated_at"
    | "owner_kind"
    | "owner_id",
) => {
  const current = sql`${alias}.${sql(column)}`;
  return mode === "before"
    ? sql`CASE WHEN ${alias}.task_automation_hold IS NULL THEN ${current}
    ELSE json_extract(${alias}.task_automation_hold, ${`$.before.${column}`}) END`
    : current;
};
