import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_gate_hits (
    at INTEGER NOT NULL,
    rule TEXT NOT NULL,
    attempted TEXT NOT NULL,
    place TEXT NOT NULL,
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    agent_id TEXT,
    person_id TEXT,
    wakeup_id TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_kin_gate_hits_at ON kin_gate_hits (at)`;
});
