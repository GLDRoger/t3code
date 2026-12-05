// @effect-diagnostics nodeBuiltinImport:off -- These cases compare the tree and its restore copies with the service's index.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DAY, failure, itemOf, orgId, owner, rhea } from "./files.testkit.ts";
import { database, fixture, tree } from "./model/fixture.testkit.ts";

const fresh = database();

const liveBrief = Effect.gen(function* () {
  const sample = yield* fixture;
  yield* sample.addDoc;
  yield* sample.saveDoc("owner", 1, "First draft");
  assert.isTrue(yield* sample.files.syncDoc(orgId, "brief"));
  return sample;
});

it.effect("files an unindexed draft under Found on the computer when its folder is purged", () =>
  Effect.gen(function* () {
    const { files, onDisk, roleOf } = yield* fixture;
    const company = yield* roleOf("company");
    const plans = itemOf(yield* files.makeFolder(orgId, owner, company, "Plans"));
    const text = "A draft saved on the host";
    NodeFS.writeFileSync(onDisk("Company", "Plans", "Draft.txt"), text);
    yield* files.trash(orgId, owner, [plans.id]);
    const trash = yield* files.list(orgId, owner, { view: "trash" });
    assert.deepStrictEqual(
      trash.items.map((item) => item.id),
      [plans.id],
    );
    assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 1), { removed: 1 });
    assert.strictEqual(
      NodeFS.readFileSync(onDisk("Found on the computer", "Draft.txt"), "utf8"),
      text,
    );
  }).pipe(Effect.provide(fresh)),
);

it.effect("refuses to file a new client in an unindexed directory with the same name", () =>
  Effect.gen(function* () {
    const { files, onDisk, roleOf, sql } = yield* fixture;
    yield* roleOf("clients");
    NodeFS.mkdirSync(onDisk("Clients", "Harbourline"));
    NodeFS.writeFileSync(onDisk("Clients", "Harbourline", "Draft.txt"), "Existing draft");
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'client-fixture', 'Clients', 'C', 1)`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, state)
      VALUES (${orgId}, 'harbourline', 'client-fixture', 'C-1', 'Harbourline', 'person',
        ${rhea}, 'person', 'seed:harbourline', 1, 1, 'open')`;
    const clash = yield* failure(files.folderFor(orgId, "client:harbourline"));
    assert.strictEqual(clash.reason, "invalid_state");
    const roles = yield* sql`SELECT file_id FROM kin_files
      WHERE org_id = ${orgId} AND role = 'client:harbourline'`;
    assert.isEmpty(roles);
    assert.strictEqual(
      NodeFS.readFileSync(onDisk("Clients", "Harbourline", "Draft.txt"), "utf8"),
      "Existing draft",
    );
  }).pipe(Effect.provide(fresh)),
);

it.effect("keeps recent Trash after a sudden wall-clock jump", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DAY);
    const { files, roleOf, upload } = yield* fixture;
    const company = yield* roleOf("company");
    const item = yield* upload(owner, company, "Draft.txt", "Draft to restore");
    yield* files.trash(orgId, owner, [item.id]);
    yield* files.sweep(orgId);
    yield* TestClock.adjust(2 * DAY);
    yield* files.sweep(orgId).pipe(
      Effect.updateService(Clock.Clock, (clock) => ({
        ...clock,
        currentTimeMillis: Effect.succeed(366 * DAY),
      })),
    );
    const trash = yield* files.list(orgId, owner, { view: "trash" });
    assert.include(
      trash.items.map(({ id }) => id),
      item.id,
    );
  }).pipe(Effect.provide(fresh)),
);

// known gap: a person downloading a file after a partial host restore omitted its download copy.
it.effect.fails(
  "recovers or reports a missing download copy while the indexed tree file still exists",
  () =>
    Effect.gen(function* () {
      const { files, onDisk, restart, roleOf, upload } = yield* fixture;
      const company = yield* roleOf("company");
      const item = yield* upload(owner, company, "Draft.txt", "Draft on disk");
      const copy = yield* files.bytesFor(orgId, owner, item.id);
      assert(copy?._tag === "bytes");
      NodeFS.unlinkSync(copy.path);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Draft.txt"), "utf8"),
        "Draft on disk",
      );
      const restarted = yield* restart;
      yield* restarted.sweep(orgId);
      const download = yield* restarted.bytesFor(orgId, owner, item.id);
      const report = yield* restarted.check(orgId, owner);
      assert.isTrue(
        (download?._tag === "bytes" && NodeFS.existsSync(download.path)) ||
          report.problems.some(({ id }) => id === item.id),
      );
    }).pipe(Effect.provide(fresh)),
);

// known gap: a person who files a Doc in a different home and then opens Files.
it.effect.fails("moves a mirrored Docs file when its Docs home changes", () =>
  Effect.gen(function* () {
    const { files, onDisk, sql } = yield* liveBrief;
    yield* sql`UPDATE kin_records SET fields_json = '{"home":"unfiled"}'
      WHERE org_id = ${orgId} AND record_id = 'brief'`;
    yield* files.syncDoc(orgId, "brief");
    assert.deepStrictEqual(
      tree(onDisk()).filter(([, , text]) => text === "First draft"),
      [["Unfiled/Brief.md", "file", "First draft"]],
    );
  }).pipe(Effect.provide(fresh)),
);

// known gap: an owner who checks Files after saving a same-length edit on the host.
it.effect.fails(
  "reports tree bytes that differ from their indexed version even at the same size",
  () =>
    Effect.gen(function* () {
      const { files, onDisk, roleOf, upload } = yield* fixture;
      const company = yield* roleOf("company");
      const item = yield* upload(owner, company, "Draft.txt", "before");
      NodeFS.writeFileSync(onDisk("Company", "Draft.txt"), "edited");
      const report = yield* files.check(orgId, owner);
      assert.deepStrictEqual(
        report.problems.map(({ id, problem }) => [id, problem]),
        [[item.id, "changed"]],
      );
    }).pipe(Effect.provide(fresh)),
);
