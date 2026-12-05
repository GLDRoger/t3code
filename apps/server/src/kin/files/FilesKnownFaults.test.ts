// @effect-diagnostics nodeBuiltinImport:off -- These cases compare the tree and its restore copies with the service's index.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DAY, itemOf, orgId, owner, rhea } from "./files.testkit.ts";
import { database, fixture, tree } from "./model/fixture.testkit.ts";

const fresh = database();

const liveBrief = Effect.gen(function* () {
  const sample = yield* fixture;
  yield* sample.addDoc;
  yield* sample.saveDoc("owner", 1, "First draft");
  assert.isTrue(yield* sample.files.syncDoc(orgId, "brief"));
  return sample;
});

// open fault F1: Empty Trash deletes bytes it never listed.
it.effect.fails("keeps unindexed files when an indexed folder is permanently deleted", () =>
  Effect.gen(function* () {
    const { files, onDisk, roleOf, stateDir } = yield* fixture;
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
    yield* Effect.result(files.emptyTrash(orgId, owner, 1));
    assert.isTrue(tree(stateDir).some(([, , bytes]) => bytes === text));
  }).pipe(Effect.provide(fresh)),
);

// open fault F2: a new role takes ownership of an existing unindexed directory.
it.effect.fails("places a new client folder separately from an unindexed directory", () =>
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
    const id = yield* files.folderFor(orgId, "client:harbourline");
    const [row] = yield* sql<{ name: string }>`SELECT disk_name AS name FROM kin_files
      WHERE org_id = ${orgId} AND file_id = ${id}`;
    assert.isDefined(row);
    assert.notStrictEqual(
      NodeFS.statSync(onDisk("Clients", row!.name)).ino,
      NodeFS.statSync(onDisk("Clients", "Harbourline")).ino,
    );
  }).pipe(Effect.provide(fresh)),
);

// open fault F3: a forward wall-clock jump expires a recently trashed file.
it.effect.fails("keeps recent Trash after a sudden wall-clock jump", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DAY);
    const { files, roleOf, upload } = yield* fixture;
    const company = yield* roleOf("company");
    const item = yield* upload(owner, company, "Draft.txt", "Draft to restore");
    yield* files.trash(orgId, owner, [item.id]);
    yield* files.sweep(orgId);
    yield* TestClock.setTime(366 * DAY);
    yield* files.sweep(orgId);
    const trash = yield* files.list(orgId, owner, { view: "trash" });
    assert.include(
      trash.items.map(({ id }) => id),
      item.id,
    );
  }).pipe(Effect.provide(fresh)),
);

// open fault F4: a rolled-back replace leaves new bytes under the old row when its old copy is missing.
it.effect.fails(
  "keeps old tree bytes if a replacement cannot commit and its restore copy is missing",
  () =>
    Effect.gen(function* () {
      const { files, onDisk, saveDoc, sql } = yield* liveBrief;
      const [doc] = yield* sql<{ id: string }>`SELECT file_id AS id FROM kin_files
      WHERE org_id = ${orgId} AND record_id = 'brief'`;
      const copy = yield* files.bytesFor(orgId, owner, doc!.id);
      assert(copy?._tag === "bytes");
      NodeFS.unlinkSync(copy.path);
      yield* saveDoc("owner", 2, "Second draft");
      yield* sql`CREATE TEMP TRIGGER refuse_test_replace BEFORE UPDATE OF doc_version ON kin_files
      WHEN NEW.doc_version = 2 BEGIN SELECT RAISE(ABORT, 'fixture rejects version 2'); END`;
      const error = yield* Effect.flip(files.syncDoc(orgId, "brief"));
      assert.strictEqual(error._tag, "SqlError");
      const [row] = yield* sql<{ version: number }>`SELECT doc_version AS version FROM kin_files
      WHERE org_id = ${orgId} AND file_id = ${doc!.id}`;
      assert.strictEqual(row?.version, 1);
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Brief.md"), "utf8"), "First draft");
    }).pipe(Effect.provide(fresh)),
);

// open fault F5: the startup check overlooks a live file whose only download copy is missing.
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

// open fault F6: the Files mirror keeps a moved Docs item under its first home.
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

// open fault F7: the check overlooks same-size changes to tree bytes.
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
