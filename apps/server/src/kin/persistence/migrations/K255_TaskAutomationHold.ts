import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(kin_records)`;
  if (!columns.some(({ name }) => name === "task_automation_hold"))
    yield* sql`ALTER TABLE kin_records ADD COLUMN task_automation_hold TEXT NULL`;
});
