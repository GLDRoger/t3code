import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_provider_plan_notices (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    provider_instance_id TEXT NOT NULL,
    account_key TEXT NOT NULL,
    window_kind TEXT NOT NULL CHECK (window_kind IN ('weekly', 'monthly')),
    reset_minute INTEGER NOT NULL,
    warned_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, provider_instance_id, account_key, window_kind, reset_minute)
  )`;
});
