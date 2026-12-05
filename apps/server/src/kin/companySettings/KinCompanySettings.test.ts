import { assert, it } from "@effect/vitest";
import { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../../persistence/Sqlite.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as CompanySettings from "./KinCompanySettings.ts";

const orgId = KinOrgId.make("tidewater-freight");
const person = (id: string): PersonIdentity => ({
  _tag: "person",
  orgId,
  personId: KinPersonId.make(id),
});
const owner = person("rhea");
const coOwner = person("meera");
const member = person("zoya");

const layer = CompanySettings.layer.pipe(
  Layer.provideMerge(KinPersistence.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* CompanySettings.KinCompanySettings;
  const createdAt = "1970-01-01T00:00:00.000Z";
  yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
    VALUES (${orgId}, 'Tidewater Freight', ${createdAt})`;
  yield* sql`INSERT INTO kin_people
    (person_id, org_id, handle, display_name, created_at, access) VALUES
      (${owner.personId}, ${orgId}, 'rhea', 'Rhea', ${createdAt}, 'owner'),
      (${coOwner.personId}, ${orgId}, 'meera', 'Meera', ${createdAt}, 'co_owner'),
      (${member.personId}, ${orgId}, 'zoya', 'Zoya', ${createdAt}, 'member')`;
  return { sql, settings };
});

it.effect("reads defaults and saved scheduled-run caps by the person's access", () =>
  Effect.gen(function* () {
    const { settings } = yield* setup;
    assert.strictEqual(yield* settings.scheduledRunCap(member), 20);
    assert.strictEqual(yield* settings.scheduledRunCap(owner), 60);
    assert.strictEqual(yield* settings.scheduledRunCap(coOwner), 60);

    yield* settings.set([owner], { orgId, rev: 0, key: "scheduledRunMemberDailyCap", value: 12 });
    yield* settings.set([coOwner], { orgId, rev: 1, key: "scheduledRunOwnerDailyCap", value: 75 });
    assert.strictEqual(yield* settings.scheduledRunCap(member), 12);
    assert.strictEqual(yield* settings.scheduledRunCap(owner), 75);
    assert.strictEqual(yield* settings.scheduledRunCap(coOwner), 75);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses scheduled-run caps outside the bounds without advancing the revision", () =>
  Effect.gen(function* () {
    const { settings } = yield* setup;
    for (const key of ["scheduledRunMemberDailyCap", "scheduledRunOwnerDailyCap"] as const) {
      for (const value of [0, 121]) {
        const failure = yield* Effect.flip(settings.set([owner], { orgId, rev: 0, key, value }));
        assert.include(failure, { _tag: "KinChatError", reason: "invalid_state" });
      }
    }
    assert.strictEqual((yield* settings.get(orgId)).rev, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("falls back to scheduled-run defaults for a corrupt settings document", () =>
  Effect.gen(function* () {
    const { sql, settings } = yield* setup;
    yield* sql`INSERT INTO kin_company_settings (org_id, settings_json, rev) VALUES (${orgId}, '{', 1)`;
    assert.strictEqual(yield* settings.scheduledRunCap(member), 20);
    assert.strictEqual(yield* settings.scheduledRunCap(coOwner), 60);
  }).pipe(Effect.provide(layer)),
);
