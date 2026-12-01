import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('kin_schedules')`).map(
      (row) => row.name,
    ),
  );
  if (["brings", "week_numbers", "when_quiet", "covers"].every((name) => columns.has(name))) return;
  if (!columns.has("brings"))
    yield* sql`ALTER TABLE kin_schedules ADD COLUMN brings TEXT NOT NULL DEFAULT 'news'
      CHECK (brings IN ('news', 'day_ahead', 'day_done'))`;
  if (!columns.has("week_numbers"))
    yield* sql`ALTER TABLE kin_schedules ADD COLUMN week_numbers INTEGER NOT NULL DEFAULT 0
      CHECK (week_numbers IN (0, 1))`;
  if (!columns.has("when_quiet"))
    yield* sql`ALTER TABLE kin_schedules ADD COLUMN when_quiet TEXT NOT NULL DEFAULT 'skip'
      CHECK (when_quiet IN ('skip', 'skip_days_off', 'send'))`;
  if (!columns.has("covers")) yield* sql`ALTER TABLE kin_schedules ADD COLUMN covers TEXT`;
  yield* sql`UPDATE kin_schedules SET brings = 'day_ahead', when_quiet = 'skip_days_off'
    WHERE check_in = 1 AND schedule_id = 'checkin-morning'`;
  yield* sql`UPDATE kin_schedules SET brings = 'day_done'
    WHERE check_in = 1 AND schedule_id = 'checkin-evening'`;
  yield* sql`UPDATE kin_schedules AS weekly SET week_numbers = 1, when_quiet = 'send', covers = (
      SELECT morning.schedule_id FROM kin_schedules morning
      WHERE morning.org_id = weekly.org_id AND morning.agent_id = weekly.agent_id
        AND morning.schedule_id = 'checkin-morning' AND morning.check_in = 1
        AND morning.deleted_at IS NULL)
    WHERE weekly.check_in = 1 AND weekly.schedule_id = 'checkin-weekly'`;
  yield* sql`UPDATE kin_events SET json = CASE json_extract(json, '$.checkIn.scheduleId')
      WHEN 'checkin-evening' THEN json_set(json, '$.checkIn.brings', 'day_done')
      ELSE CASE WHEN json_extract(json, '$.checkIn.figures') = 1
        THEN json_set(json, '$.checkIn.brings', 'day_ahead', '$.checkIn.covers', 'checkin-weekly')
        ELSE json_set(json, '$.checkIn.brings', 'day_ahead') END END
    WHERE tag = 'pulse' AND CASE WHEN json_valid(json) THEN
      json_extract(json, '$.checkIn.scheduleId') IN ('checkin-morning', 'checkin-evening') END`;
});
