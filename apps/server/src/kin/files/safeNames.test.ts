// @effect-diagnostics nodeBuiltinImport:off -- these tests probe naming on the real temporary disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import fileDevice from "../persistence/migrations/K255_FileDevice.ts";
import { make } from "./KinFiles.ts";
import { failure, filesTest, itemOf, orgId, owner, rhea, setup } from "./files.testkit.ts";

const test = filesTest();

test("the same visible folded name can't be created twice or arrive by upload, rename, move, copy or Restore", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload } = yield* setup;
    const company = yield* roleOf("company");
    const unfiled = yield* roleOf("unfiled");
    const other = itemOf(yield* files.makeFolder(orgId, owner, unfiled, "STRASSE"));
    yield* files.trash(orgId, owner, [other.id]);
    yield* files.makeFolder(orgId, owner, unfiled, "Straße");
    assert.include((yield* failure(files.restore(orgId, owner, [other.id]))).message, "already on");
    yield* files.makeFolder(orgId, owner, company, "STRASSE");
    assert.include(
      (yield* failure(files.makeFolder(orgId, owner, company, "Straße"))).message,
      "already on",
    );
    const source = itemOf(yield* files.makeFolder(orgId, owner, unfiled, "Plans"));
    assert.include(
      (yield* failure(files.rename(orgId, owner, source.id, "STRASSE"))).message,
      "already on",
    );
    yield* files.rename(orgId, owner, source.id, "New");
    yield* files.makeFolder(orgId, owner, company, "NEW");
    assert.include(
      (yield* failure(files.move(orgId, owner, [source.id], company))).message,
      "already on",
    );
    assert.include(
      (yield* failure(files.copy(orgId, owner, [source.id], company))).message,
      "already on",
    );
    yield* upload(owner, company, "οδος.txt", "one");
    assert.include(
      (yield* failure(upload(owner, company, "οδοσ.txt", "two"))).message,
      "already on",
    );
  }));

test("on a folding disk, trashing a person's folder cannot take a client's files", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, sql, onDisk } = yield* setup;
    const clients = yield* roleOf("clients");
    const mine = itemOf(yield* files.makeFolder(orgId, owner, clients, "STRASSE"));
    const probe = Option.getOrThrow(yield* files.own.diskNames(orgId));
    assert.strictEqual(NodeFS.existsSync(onDisk("Clients", "Straße")), probe.foldsSharpS);
    assert.strictEqual(Option.getOrThrow(yield* files.own.diskNames(orgId)), probe);
    assert.isFalse(
      NodeFS.readdirSync(onDisk()).some((name) => name.startsWith(".kin-name-probe-")),
    );
    for (const [left, right, aliased] of [
      ["Case-probe", "case-probe", probe.foldsCase],
      ["Café-probe", "Cafe\u0301-probe", probe.foldsUnicodeForm],
    ] as const) {
      NodeFS.mkdirSync(onDisk("Clients", left));
      assert.strictEqual(NodeFS.existsSync(onDisk("Clients", right)), aliased);
      NodeFS.rmdirSync(onDisk("Clients", left));
    }
    if (!probe.foldsSharpS) return;
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'clients', 'Clients', 'C', 1)`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at)
      VALUES (${orgId}, 'c1', 'clients', 'C-1', 'Straße', 'person', ${rhea}, 'person', 'seed:c1', 1, 1)`;
    const client = yield* files.folderFor(orgId, "client:c1");
    yield* upload(owner, client, "Brief.txt", "client bytes");
    yield* files.trash(orgId, owner, [mine.id]);
    yield* files.emptyTrash(orgId, owner, 1);
    const { item } = yield* files.get(orgId, owner, { id: client });
    const clientFile = onDisk("Clients", item.name, "Brief.txt");
    assert.isTrue(
      NodeFS.existsSync(clientFile),
      "trashing the person's folder took the client's bytes",
    );
    assert.strictEqual(NodeFS.readFileSync(clientFile, "utf8"), "client bytes");
  }));

test("role folders never adopt a foreign folder, and the same folder reattaches after restart", () =>
  Effect.gen(function* () {
    const { files, roleOf, stateDir, onDisk } = yield* setup;
    yield* roleOf("money.bills");
    const foreign = onDisk("Money", "Bills and receipts", "2099-01");
    NodeFS.mkdirSync(foreign);
    NodeFS.writeFileSync(NodePath.join(foreign, "not-filed.txt"), "foreign");
    assert.include(
      (yield* failure(files.folderFor(orgId, "money.bills:2099-01"))).message,
      "already on",
    );
    assert.strictEqual(
      NodeFS.readFileSync(NodePath.join(foreign, "not-filed.txt"), "utf8"),
      "foreign",
    );

    const role = "money.bills:2099-02";
    const id = yield* files.folderFor(orgId, role);
    const restart = yield* make({
      stateDir,
      attachmentsDir: NodePath.join(stateDir, "attachments"),
    });
    assert.strictEqual(yield* restart.folderFor(orgId, role), id);
    const made = onDisk("Money", "Bills and receipts", "2099-02");
    NodeFS.renameSync(made, `${made} (original)`);
    NodeFS.mkdirSync(made);
    assert.strictEqual((yield* failure(restart.folderFor(orgId, role))).reason, "invalid_state");
  }));

test("the check reports existing folded disk collisions without hiding either indexed item", () =>
  Effect.gen(function* () {
    const { files, roleOf, sql, onDisk } = yield* setup;
    const company = yield* roleOf("company");
    const first = itemOf(yield* files.makeFolder(orgId, owner, company, "A"));
    const old = itemOf(yield* files.makeFolder(orgId, owner, company, "Prior name"));
    NodeFS.renameSync(onDisk("Company", "Prior name"), onDisk("Company", "Ａ"));
    yield* sql`UPDATE kin_files SET name = 'Ａ', disk_name = 'Ａ'
      WHERE org_id = ${orgId} AND file_id = ${old.id}`;
    assert.strictEqual((yield* files.get(orgId, owner, { path: "Company/A" })).item.id, first.id);
    assert.strictEqual((yield* files.get(orgId, owner, { path: "Company/Ａ" })).item.id, old.id);
    const { problems } = yield* files.check(orgId, owner);
    assert.deepInclude(problems, { path: "Company › A", problem: "changed" });
    assert.deepInclude(problems, { path: "Company › Ａ", problem: "changed" });
    assert.deepStrictEqual(NodeFS.readdirSync(onDisk("Company")).toSorted(), ["A", "Ａ"]);
  }));

test("adding file devices keeps old rows and inodes, and rerunning preserves recorded devices", () =>
  Effect.gen(function* () {
    const { files, roleOf, sql } = yield* setup;
    const folder = itemOf(
      yield* files.makeFolder(orgId, owner, yield* roleOf("company"), "Existing"),
    );
    const current = sql<{ inode: string; device: string | null }>`SELECT inode, device
      FROM kin_files WHERE org_id = ${orgId} AND file_id = ${folder.id}`;
    const before = yield* current;
    assert.isString(before[0]?.inode);
    assert.isString(before[0]?.device);
    yield* sql`ALTER TABLE kin_files DROP COLUMN device`;
    yield* fileDevice;
    assert.deepStrictEqual(yield* current, [{ inode: before[0]!.inode, device: null }]);
    yield* sql`UPDATE kin_files SET device = ${before[0]!.device}
      WHERE org_id = ${orgId} AND file_id = ${folder.id}`;
    yield* fileDevice;
    assert.deepStrictEqual(yield* current, before);
  }));
