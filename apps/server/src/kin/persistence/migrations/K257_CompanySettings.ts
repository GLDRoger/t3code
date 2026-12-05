import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_company_settings (
    org_id TEXT PRIMARY KEY NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    settings_json TEXT NOT NULL,
    rev INTEGER NOT NULL CHECK (rev >= 1)
  )`;
});
