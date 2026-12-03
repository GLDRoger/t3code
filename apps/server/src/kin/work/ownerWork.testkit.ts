import type { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

export const demoteBeforeSave = (
  sql: SqlClient.SqlClient,
  orgId: KinOrgId,
  personId: KinPersonId,
) => {
  const transaction = sql.withTransaction;
  const demote = sql`UPDATE kin_people SET access = 'member' WHERE org_id = ${orgId} AND person_id = ${personId}`;
  const withDemotion: typeof transaction = (write) =>
    demote.pipe(Effect.andThen(transaction(write)));
  return vi.spyOn(sql, "withTransaction").mockImplementationOnce(withDemotion);
};
