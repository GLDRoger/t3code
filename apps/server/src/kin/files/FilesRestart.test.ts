// @effect-diagnostics nodeBuiltinImport:off -- Stop a service process after a real disk mutation and reopen its files.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { itemOf, orgId, owner, rhea } from "./files.testkit.ts";
import {
  type Boundary,
  type CrashInput,
  type Operation,
  stoppedAfterSyscall,
} from "./model/crash-worker.testkit.ts";
import { database, fixture, tree, type DiskEntry } from "./model/fixture.testkit.ts";

const fresh = database();
const worker = NodeURL.fileURLToPath(new URL("./model/crash-worker.testkit.ts", import.meta.url));
const runProcess = NodeUtil.promisify(NodeChildProcess.execFile);

const stop = (input: CrashInput) =>
  Effect.promise(async (signal) => {
    try {
      await runProcess(process.execPath, [worker, JSON.stringify(input)], { signal });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === stoppedAfterSyscall) return;
      return new Error(`Crash boundary ${input.operation} / ${input.boundary.method} was missed`, {
        cause: error,
      });
    }
    return new Error("Crash worker exited normally");
  });

const live = "^kin/files/[^/]+/Company/";
const stage = "^kin/files-staging/[^/]+/";
const trash = "^kin/files-trash/[^/]+/";
const byteTemp = `${stage}\\.kin-`;
const hold = `${trash}\\.kin-purge-[^/]+`;
const boundaries = [
  ["folder", "folder placed", { method: "mkdir", path: `${live}New$` }],
  ["case", "final spelling", { method: "rename", path: `${live}KEPT\\.txt$`, argument: 1 }],
  ["move", "staging unlinked", { method: "unlink", path: byteTemp }],
  ["trash", "slot created", { method: "mkdir", path: `${trash}F-[0-9]+$` }],
  ["trash", "source moved to staging", { method: "rename", path: byteTemp, argument: 1 }],
  ["trash", "staging unlinked", { method: "unlink", path: byteTemp }],
  ["restore", "staging unlinked", { method: "unlink", path: byteTemp }],
  ["restore", "slot reclaimed", { method: "rmdir", path: `${trash}F-[0-9]+$` }],
  ["purge", "hold created", { method: "mkdir", path: hold }],
  ["purge", "slot put into hold", { method: "rename", path: hold, argument: 1 }],
  [
    "purge",
    "index committed before reclaim",
    { method: "rm", path: `${hold}/F-[0-9]+/Kept\\.txt$`, before: true },
  ],
  ["purge", "hold reclaimed", { method: "rmdir", path: `${hold}$` }],
  ["replace", "Docs text staging reclaimed", { method: "rm", path: `${stage}[0-9a-f]` }],
] satisfies ReadonlyArray<readonly [Operation, string, Boundary]>;

type Row = {
  id: string;
  parent: string | null;
  name: string;
  disk: string;
  kind: string;
  sha: string | null;
  trashed: number;
};
type Problem = { path: string; problem: string };
const order = (items: ReadonlyArray<Problem>) =>
  items.map(({ path, problem }) => `${problem} ${path}`).sort();
const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

function disagreements(
  rows: ReadonlyArray<Row>,
  onDisk: ReadonlyArray<DiskEntry>,
  region: "live" | "Trash",
  root: string,
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chainOf = (row: Row): Array<Row> => {
    const parent = row.parent === null ? undefined : byId.get(row.parent);
    return parent === undefined ? [] : [...chainOf(parent), row];
  };
  const indexed = new Set<string>();
  const actual = new Map(onDisk.map(([path, kind, text]) => [path, { kind, text }]));
  const problems: Array<Problem> = [];
  for (const row of rows) {
    if (row.parent === null) continue;
    const chain = chainOf(row);
    const slot = chain.findLastIndex((part) => part.trashed === 1);
    const inTrash = slot >= 0;
    if (inTrash !== (region === "Trash")) continue;
    const parts = chain.slice(slot < 0 ? 0 : slot);
    const path = parts.map((part) => part.disk).join("/");
    const id = chain[slot]?.id;
    const physical = id === undefined ? path : `${id}/${path}`;
    const shown = parts.map((part) => part.name).join(" › ");
    const display = slot < 0 ? shown : `Trash › ${shown}`;
    if (id !== undefined) indexed.add(id);
    indexed.add(physical);
    const nativePath = NodePath.join(root, ...physical.split("/"));
    const found =
      actual.get(physical) ??
      (NodeFS.existsSync(nativePath)
        ? {
            kind: NodeFS.statSync(nativePath).isDirectory() ? "folder" : "file",
            text: row.kind === "file" ? NodeFS.readFileSync(nativePath, "utf8") : undefined,
          }
        : undefined);
    if (found === undefined) problems.push({ path: display, problem: "missing" });
    else if (found.kind !== row.kind || (found.text !== undefined && hash(found.text) !== row.sha))
      problems.push({ path: display, problem: "changed" });
  }
  for (const [path, kind] of onDisk) {
    if (indexed.has(path)) continue;
    if (region === "Trash") {
      if (
        !path.includes("/") &&
        (kind !== "folder" || onDisk.some(([child]) => child.startsWith(`${path}/`)))
      )
        problems.push({ path: `Trash › ${path}`, problem: "unknown" });
    } else {
      problems.push({ path: path.split("/").join(" › "), problem: "unknown" });
    }
  }
  return problems;
}

const checkBoundary = ([operation, phase, boundary]: readonly [Operation, string, Boundary]) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60_000);
    const sample = yield* fixture;
    const { files, sql, roleOf, upload, stateDir } = sample;
    const company = yield* roleOf("company");
    const destination = itemOf(yield* files.makeFolder(orgId, owner, company, "Destination")).id;
    const original = "person's original bytes";
    const item = (yield* upload(owner, company, "Kept.txt", original)).id;
    if (operation === "restore" || operation === "purge") yield* files.trash(orgId, owner, [item]);
    if (operation === "replace") {
      yield* sample.addDoc;
      yield* sample.saveDoc("owner", 1, "First draft");
      yield* files.syncDoc(orgId, "brief");
      yield* sample.saveDoc("member", 2, "Final draft");
    }
    const [db] = yield* sql<{ name: string; file: string }>`PRAGMA database_list`;
    const filename = db!.file;
    const missed = yield* stop({
      operation,
      boundary,
      filename,
      stateDir,
      org: orgId,
      person: rhea,
      company,
      destination,
      item,
    });
    if (missed !== undefined) return yield* Effect.die(missed);
    yield* Effect.gen(function* () {
      const restarted = yield* sample.restart;
      const reopenedSql = yield* SqlClient.SqlClient;
      yield* restarted.sweep(orgId);
      const rows =
        yield* reopenedSql<Row>`SELECT file_id AS id, parent_id AS parent, name, disk_name AS disk,
        kind, sha256 AS sha, (trashed_at IS NOT NULL) AS trashed FROM kin_files WHERE org_id = ${orgId}`;
      const root = restarted.rootDir(orgId);
      const trashRoot = restarted.trashDir(orgId);
      const active = tree(root);
      const discarded = tree(trashRoot);
      const staging = tree(NodePath.join(stateDir, "kin", "files-staging"));
      const report = yield* restarted.check(orgId, owner);
      const kept = [...active, ...discarded].filter(([, , text]) => text === original);
      const indexed = rows.filter(({ sha }) => sha === hash(original));
      if (operation === "purge" && boundary.before) {
        assert.isEmpty(indexed);
        const [holdDir] = NodeFS.readdirSync(trashRoot);
        assert.match(holdDir ?? "", /^\.kin-purge-/);
        assert.deepStrictEqual(kept, [[`${holdDir}/${item}/Kept.txt`, "file", original]]);
      } else if (operation === "purge" && phase === "hold reclaimed") {
        assert.isEmpty(indexed);
        assert.isEmpty(discarded);
        assert.isEmpty(kept);
      } else {
        assert.deepStrictEqual(
          indexed.map(({ id }) => id),
          [item],
        );
        assert.lengthOf(kept, 1);
      }
      if (operation === "trash" && phase !== "slot created") {
        assert.deepStrictEqual(kept, [[`${item}/Kept.txt`, "file", original]]);
        assert.deepInclude(report.problems, { path: `Trash › ${item}`, problem: "unknown" });
      }
      if (operation === "replace") {
        assert.deepStrictEqual(
          active.filter(([path]) => path === "Company/Brief.md"),
          [["Company/Brief.md", "file", "Final draft"]],
          "The startup mirror finishes the committed Docs version",
        );
        const byHash = yield* reopenedSql<{ sha: string }>`SELECT sha256 AS sha FROM kin_file_copies
          WHERE org_id = ${orgId} AND sha256 IN (${hash("First draft")}, ${hash("Final draft")})`;
        assert.sameMembers(
          byHash.map(({ sha }) => sha),
          [hash("First draft"), hash("Final draft")],
        );
      }
      const expected = [
        ...disagreements(rows, active, "live", root),
        ...disagreements(rows, discarded, "Trash", trashRoot),
      ];
      if (phase !== "source moved to staging")
        assert.isEmpty(staging.filter(([, kind]) => kind === "file"));
      assert.deepStrictEqual(order(report.problems), order(expected));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.provide(fresh));

const testCases = (cases: ReadonlyArray<readonly [Operation, string, Boundary]>) =>
  cases.map((boundary) => ({ title: boundary.slice(0, 2).join(": "), boundary }));

it.effect.each(testCases(boundaries))("restart after $title", ({ boundary }) =>
  checkBoundary(boundary),
);
