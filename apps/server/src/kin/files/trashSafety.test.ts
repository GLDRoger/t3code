// @effect-diagnostics nodeBuiltinImport:off -- the tests place and inspect real Trash bytes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { failure, filesTest, itemOf, member, orgId, owner, setup } from "./files.testkit.ts";

const test = filesTest();

test("Empty Trash files unknown bytes for owners, and only deletes matching trashed bytes", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, onDisk } = yield* setup;
    const company = yield* roleOf("company");
    const box = itemOf(yield* files.makeFolder(orgId, owner, company, "Box"));
    const doomed = yield* upload(owner, box.id, "Doomed.txt", "known");
    const nested = itemOf(yield* files.makeFolder(orgId, owner, box.id, "Nested"));
    const child = yield* upload(owner, nested.id, "Known.txt", "inside the box");
    yield* files.trash(orgId, owner, [doomed.id]);
    const live = yield* upload(owner, company, "Live.txt", "live bytes");
    NodeFS.mkdirSync(onDisk("Company", "Box", "From shell"));
    NodeFS.writeFileSync(onDisk("Company", "Box", "From shell", "Outside.txt"), "outside bytes");
    yield* files.trash(orgId, owner, [box.id]);
    const slot = NodePath.join(files.trashDir(orgId), box.id);
    NodeFS.renameSync(onDisk("Company", "Live.txt"), NodePath.join(slot, "Box", "Live.txt"));
    const page = yield* files.list(orgId, owner, { view: "trash" });
    assert.sameMembers(
      page.items.map((item) => item.id),
      [box.id, doomed.id],
    );
    assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, page.items.length), {
      removed: 2,
    });

    const found = onDisk("Found on the computer");
    assert.isTrue(NodeFS.existsSync(found), "Empty Trash removed all unindexed and live bytes");
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(found, "From shell", "Outside.txt"), "utf8"),
      "outside bytes",
    );
    assert.strictEqual(NodeFS.readFileSync(NodePath.join(found, "Live.txt"), "utf8"), "live bytes");
    assert.isFalse(NodeFS.existsSync(slot));
    assert.isUndefined(yield* files.bytesFor(orgId, owner, doomed.id));
    assert.deepStrictEqual(NodeFS.readdirSync(found).toSorted(), ["From shell", "Live.txt"]);
    assert.isUndefined(yield* files.bytesFor(orgId, owner, child.id));
    assert.strictEqual(
      (yield* failure(files.get(orgId, owner, { id: nested.id }))).reason,
      "not_found",
    );
    assert.isEmpty((yield* files.list(orgId, owner, { view: "trash" })).items);
    assert.isUndefined((yield* files.get(orgId, owner, { id: live.id })).item.trashed);
    const recovered = (yield* files.get(orgId, owner, {
      path: "Found on the computer/From shell/Outside.txt",
    })).item;
    assert.strictEqual(recovered.audience, "owners");
    assert.isUndefined(yield* files.bytesFor(orgId, member, recovered.id));
    const bytes = yield* files.bytesFor(orgId, owner, recovered.id);
    assert.strictEqual(
      bytes?._tag === "bytes" && NodeFS.readFileSync(bytes.path, "utf8"),
      "outside bytes",
    );
    assert.deepInclude((yield* files.check(orgId, owner)).problems, {
      id: recovered.id,
      path: "Found on the computer › From shell › Outside.txt",
      problem: "unknown",
    });
  }));

test("Empty Trash keeps an unrelated inode which replaced the bytes at a trashed file's name", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, onDisk } = yield* setup;
    const company = yield* roleOf("company");
    const original = yield* upload(owner, company, "Swap.txt", "original");
    yield* files.trash(orgId, owner, [original.id]);
    const slot = NodePath.join(files.trashDir(orgId), original.id);
    NodeFS.renameSync(NodePath.join(slot, "Swap.txt"), onDisk("Company", "Original.txt"));
    NodeFS.writeFileSync(NodePath.join(slot, "Swap.txt"), "replacement");
    assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 1), { removed: 1 });
    const recovered = onDisk("Found on the computer", "Swap.txt");
    assert.isTrue(NodeFS.existsSync(recovered), "Empty Trash removed the replacement inode");
    assert.strictEqual(NodeFS.readFileSync(recovered, "utf8"), "replacement");
  }));

test("Empty Trash cannot remove beyond the page an owner was shown", () =>
  Effect.gen(function* () {
    const { files, roleOf, sql } = yield* setup;
    const company = yield* roleOf("company");
    yield* sql`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 502
      )
      INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
        disk_name, disk_key, created_at, changed_at, changed_by_kind, trashed_at)
      SELECT ${orgId}, 'F-' || (10000 + n), 10000 + n, 'file', ${company},
        'Test ' || n, 'test ' || n, 'Test ' || n, 'test ' || n, 0, 0, 'system', n
      FROM seq`;
    yield* sql`UPDATE kin_files SET parent_id = 'F-9999999999'
      WHERE org_id = ${orgId} AND file_id = 'F-10502'`;
    const page = yield* files.list(orgId, owner, { view: "trash" });
    assert.lengthOf(page.items, 500);
    assert.strictEqual(
      (yield* failure(files.emptyTrash(orgId, owner, 501))).reason,
      "invalid_state",
    );
    assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, page.items.length), {
      removed: 500,
    });
    const remaining = yield* files.list(orgId, owner, { view: "trash" });
    assert.deepStrictEqual(
      remaining.items.map((item) => item.id),
      ["F-10001"],
    );
  }));
