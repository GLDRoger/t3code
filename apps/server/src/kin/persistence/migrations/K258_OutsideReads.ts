import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_outside_reads (
    org_id TEXT NOT NULL REFERENCES kin_orgs(org_id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('mail', 'github', 'calendar', 'helper', 'web')),
    item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'read', 'failed', 'skipped')),
    route_json TEXT,
    verdict_json TEXT,
    reader TEXT,
    content_sha TEXT,
    outcome TEXT CHECK (outcome IN ('wake', 'hold', 'drop')),
    tries INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    PRIMARY KEY (org_id, source, item_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_kin_outside_reads_daily
    ON kin_outside_reads (org_id, read_at) WHERE read_at IS NOT NULL`;
});
