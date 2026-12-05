// @effect-diagnostics nodeBuiltinImport:off -- these tests probe naming on the real temporary disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import fileDevice from "../persistence/migrations/K255_FileDevice.ts";
import { make } from "./KinFiles.ts";
import { failure, filesTest, itemOf, member, orgId, owner, rhea, setup } from "./files.testkit.ts";

const test = filesTest();

const seedClient = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'clients', 'Clients', 'C', 1)`;
  yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at)
      VALUES (${orgId}, 'c1', 'clients', 'C-1', 'Straße', 'person', ${rhea}, 'person', 'seed:c1', 1, 1)`;
});

test("making a folder, renaming, moving and restoring still refuse visible folded clashes", () =>
  Effect.gen(function* () {
    const { files, roleOf } = yield* setup;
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
  }));

test("copying beside the original skips a folded numbered name", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, onDisk } = yield* setup;
    const company = yield* roleOf("company");
    const original = yield* upload(owner, company, "Report.txt", "first");
    yield* upload(owner, company, "REPORT (2).TXT", "second");
    const copy = itemOf(yield* files.copy(orgId, owner, [original.id], company));
    assert.strictEqual(copy.name, "Report (3).txt");
    assert.notStrictEqual(copy.id, original.id);
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", copy.name), "utf8"), "first");
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "REPORT (2).TXT"), "utf8"), "second");
  }));

test("a repeated upload takes the next folded name without exposing hidden siblings", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, onDisk } = yield* setup;
    const company = yield* roleOf("company");
    yield* upload(owner, company, "Report.txt", "first");
    const hidden = yield* upload(owner, company, "REPORT (2).TXT", "private");
    yield* files.label(orgId, owner, hidden.id, "owners");
    NodeFS.writeFileSync(onDisk("Company", "REPORT (3).TXT"), "outside", { flag: "wx" });

    const repeated = yield* upload(member, company, "Report.txt", "repeated");
    assert.strictEqual(repeated.name, "Report (2).txt");
    const bytes = yield* files.bytesFor(orgId, member, repeated.id);
    assert.strictEqual(
      bytes?._tag === "bytes" && NodeFS.readFileSync(bytes.path, "utf8"),
      "repeated",
    );
    assert.isUndefined(yield* files.bytesFor(orgId, member, hidden.id));

    const variant = yield* upload(owner, company, "report.txt", "variant");
    assert.strictEqual(variant.name, "report (4).txt");
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", variant.name), "utf8"), "variant");
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Report.txt"), "utf8"), "first");
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "REPORT (2).TXT"), "utf8"), "private");
    assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "REPORT (3).TXT"), "utf8"), "outside");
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
    yield* seedClient(sql);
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

const restartFiles = (stateDir: string) =>
  make({ stateDir, attachmentsDir: NodePath.join(stateDir, "attachments") });

const oldDevice = "1152921504606846977";

test("a whole-tree device change reattaches client and bill folders and keeps Trash deletable", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, sql, stateDir, onDisk } = yield* setup;
    yield* seedClient(sql);
    const client = yield* files.folderFor(orgId, "client:c1");
    const bills = yield* files.folderFor(orgId, "money.bills:2099-02");
    const trashed = yield* upload(owner, yield* roleOf("company"), "Old.txt", "old bytes");
    yield* files.trash(orgId, owner, [trashed.id]);
    yield* sql`UPDATE kin_files SET device = ${oldDevice} WHERE org_id = ${orgId}`;

    const restarted = yield* restartFiles(stateDir);
    assert.strictEqual(yield* restarted.folderFor(orgId, "client:c1"), client);
    assert.strictEqual(yield* restarted.folderFor(orgId, "money.bills:2099-02"), bills);
    const logs: unknown[] = [];
    const check = yield* restarted
      .check(orgId, owner)
      .pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(message))])));
    assert.isEmpty(check.problems);
    assert.include(
      JSON.stringify(logs),
      "Files learned new identities after the tree changed devices.",
    );

    assert.deepStrictEqual(yield* restarted.emptyTrash(orgId, owner, 1), { removed: 1 });
    assert.isFalse(NodeFS.existsSync(onDisk("Found on the computer")));

    const root = NodeFS.lstatSync(onDisk(), { bigint: true });
    const [stored] = yield* sql<{
      device: string;
      inode: string;
    }>`SELECT device, inode FROM kin_files
      WHERE org_id = ${orgId} AND parent_id IS NULL`;
    assert.deepStrictEqual(stored, { device: String(root.dev), inode: String(root.ino) });
  }));

test("a partial restore does not restamp any rows even when the device changed", () =>
  Effect.gen(function* () {
    const { files, sql, stateDir, onDisk } = yield* setup;
    yield* files.folderFor(orgId, "money.bills:2099-02");
    yield* sql`UPDATE kin_files SET device = ${oldDevice} WHERE org_id = ${orgId}`;
    const roleDir = onDisk("Money", "Bills and receipts", "2099-02");
    NodeFS.rmdirSync(roleDir);
    NodeFS.writeFileSync(roleDir, "not a folder");

    const restarted = yield* restartFiles(stateDir);
    assert.strictEqual(
      (yield* failure(restarted.folderFor(orgId, "company"))).reason,
      "invalid_state",
    );
    const [changed] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
      FROM kin_files WHERE org_id = ${orgId} AND device IS NOT ${oldDevice}`;
    assert.strictEqual(changed?.count, 0);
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
    const restart = yield* restartFiles(stateDir);
    assert.strictEqual(yield* restart.folderFor(orgId, role), id);
    const made = onDisk("Money", "Bills and receipts", "2099-02");
    NodeFS.renameSync(made, `${made} (original)`);
    NodeFS.mkdirSync(made);
    const again = yield* restartFiles(stateDir);
    assert.strictEqual((yield* failure(again.folderFor(orgId, role))).reason, "invalid_state");
    assert.deepInclude((yield* again.check(orgId, owner)).problems, {
      id,
      path: "Money › Bills and receipts › 2099-02",
      problem: "changed",
    });
  }));

test("role identities keep adjacent values above JavaScript's safe integer range distinct", () =>
  Effect.gen(function* () {
    const { files, roleOf, sql, onDisk } = yield* setup;
    yield* roleOf("money.bills");
    const path = NodePath.join(
      NodeFS.realpathSync(onDisk("Money", "Bills and receipts")),
      "2099-02",
    );
    const device = BigInt(oldDevice);
    let inode = device + 2n;
    const lstat = NodeFS.promises.lstat.bind(NodeFS.promises);
    using _stat = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
      const info = await lstat(...args);
      if (String(args[0]) === path) {
        if (typeof info.ino === "bigint") Object.assign(info, { dev: device, ino: inode });
        else Object.assign(info, { dev: Number(device), ino: Number(inode) });
      }
      return info;
    });
    const role = "money.bills:2099-02";
    const id = yield* files.folderFor(orgId, role);
    const [identity] = yield* sql<{ device: string; inode: string }>`SELECT device, inode
      FROM kin_files WHERE org_id = ${orgId} AND file_id = ${id}`;
    assert.deepStrictEqual(identity, { device: String(device), inode: String(inode) });
    assert.strictEqual(yield* files.folderFor(orgId, role), id);
    inode += 1n;
    assert.strictEqual((yield* failure(files.folderFor(orgId, role))).reason, "invalid_state");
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
