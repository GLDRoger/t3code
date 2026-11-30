import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A person's message waiting for an agent's run in the chat to end; nothing else reads it. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_queued_sends (
    org_id TEXT NOT NULL,
    queued_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    client_message_id TEXT NOT NULL,
    body TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    reply_to TEXT,
    refs_json TEXT,
    agent_ids_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('waiting', 'held', 'sent', 'removed')),
    message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, queued_id),
    UNIQUE (org_id, chat_id, member_id, client_message_id)
  )`;
  // The sweep after each run: each author's waiting rows per chat, oldest first.
  yield* sql`CREATE INDEX IF NOT EXISTS kin_queued_sends_waiting
    ON kin_queued_sends(org_id, chat_id, member_id, created_at) WHERE state = 'waiting'`;
  // Retention: rows that are over, by when.
  yield* sql`CREATE INDEX IF NOT EXISTS kin_queued_sends_over ON kin_queued_sends(updated_at)
    WHERE state IN ('sent', 'removed')`;
  // Every person's message is looked up here as it wakes a lead (`ChatWake`).
  yield* sql`CREATE INDEX IF NOT EXISTS kin_queued_sends_message ON kin_queued_sends(org_id, message_id)
    WHERE message_id IS NOT NULL`;
});
