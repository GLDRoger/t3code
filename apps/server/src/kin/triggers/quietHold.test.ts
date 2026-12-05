import { assert, it } from "@effect/vitest";
import { KinChatId, KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { holdIfQuiet, holdLine } from "./quietHold.ts";

it.effect(
  "records a held post once, without writing its contents or recording a post that can go",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orgId = KinOrgId.make("fixture");
      const personId = KinPersonId.make("member");
      const chatId = KinChatId.make("fixture-chat");
      const body = "fixture notice body";
      yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Fixture', '1970-01-01')`;
      yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, time_zone, created_at)
      VALUES (${orgId}, ${personId}, 'member', 'Fixture member', 'UTC', '1970-01-01')`;
      const input = { orgId, personId, chatId, body, audience: "chat" } as const;
      const hits = sql`SELECT rule, attempted, place, person_id FROM kin_gate_hits ORDER BY rowid`;
      yield* TestClock.setTime(Date.parse("2026-11-16T12:00:00Z"));
      assert.isFalse(yield* holdIfQuiet({ ...input, kind: "notice" }));
      assert.isEmpty(yield* hits);
      yield* TestClock.setTime(Date.parse("2026-11-16T23:00:00Z"));
      assert.isTrue(yield* holdIfQuiet({ ...input, kind: "notice" }));
      const first = { rule: "hold.quiet", attempted: "notice", place: "chat", person_id: personId };
      assert.deepStrictEqual(yield* hits, [first]);
      const held = {
        ...input,
        key: "invented-dedupe-key",
        at: Date.parse("2026-11-17T07:00:00Z"),
        quiet: "away",
      } as const;
      yield* holdLine(held);
      yield* holdLine(held);
      assert.deepStrictEqual(yield* hits, [first, { ...first, rule: "hold.away" }]);
      assert.notInclude(JSON.stringify(yield* sql`SELECT * FROM kin_gate_hits`), body);
    }).pipe(Effect.provide(Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory))),
);
