import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [device] = yield* sql`SELECT 1 FROM pragma_table_info('kin_files') WHERE name = 'device'`;
  if (device === undefined) yield* sql`ALTER TABLE kin_files ADD COLUMN device TEXT`;
});
