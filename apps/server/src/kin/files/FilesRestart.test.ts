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
const hold = `${trash}\\.kin-purge-`;
const boundaries = [
  ["folder", "folder placed", { method: "mkdir", path: `${live}New$` }],
  ["case", "final spelling", { method: "rename", path: `${live}KEPT\\.txt$`, argument: 1 }],
  ["move", "staging unlinked", { method: "unlink", path: byteTemp }],
  ["trash", "slot created", { method: "mkdir", path: `${trash}F-[0-9]+$` }],
  ["restore", "staging unlinked", { method: "unlink", path: byteTemp }],
  ["restore", "slot reclaimed", { method: "rmdir", path: `${trash}F-[0-9]+$` }],
  ["purge", "hold created", { method: "mkdir", path: hold }],
  ["purge", "slot put into hold", { method: "rename", path: hold, argument: 1 }],
  ["purge", "index committed before reclaim", { method: "rm", path: hold, before: true }],
  ["purge", "hold reclaimed", { method: "rm", path: hold }],
  ["replace", "Docs text staging reclaimed", { method: "rm", path: `${stage}[0-9a-f]` }],
] satisfies ReadonlyArray<readonly [Operation, string, Boundary]>;

const openBoundaries = [
  // open fault F12: the check does not enumerate misplaced descendants.
  [
    "folder move",
    "subtree renamed",
    { method: "rename", path: `${live}Destination/Source$`, argument: 1 },
  ],
  // open fault F9: abandoned staging is neither reclaimed nor reported.
  ["copy", "bytes staged", { method: "copyFile", path: byteTemp, argument: 1 }],
  // open fault F8: uncommitted destination survives next to the original.
  [
    "copy",
    "linked at destination",
    { method: "link", path: `${live}Destination/Kept\\.txt$`, argument: 1 },
  ],
  // open fault F8: uncommitted destination survives next to the original.
  ["copy", "staging unlinked", { method: "rm", path: byteTemp }],
  // open fault F10: a hidden intermediate name escapes the check.
  ["case", "intermediate spelling", { method: "rename", path: `${live}\\.kin-`, argument: 1 }],
  // open fault F8: two tree links survive for a single row.
  [
    "move",
    "linked at destination",
    { method: "link", path: `${live}Destination/Kept\\.txt$`, argument: 1 },
  ],
  // open fault F9: the check omits the staging link.
  ["move", "source moved to staging", { method: "rename", path: byteTemp, argument: 1 }],
  // open fault F8: a live file has a duplicate in Trash.
  [
    "trash",
    "linked in slot",
    { method: "link", path: `${trash}F-[0-9]+/Kept\\.txt$`, argument: 1 },
  ],
  // open fault F11: the unindexed slot and staging link are absent from the check.
  ["trash", "source moved to staging", { method: "rename", path: byteTemp, argument: 1 }],
  // open fault F11: the misplaced file in Trash is absent from the check.
  ["trash", "staging unlinked", { method: "unlink", path: byteTemp }],
  // open fault F8: the live link and Trash entry both survive.
  ["restore", "linked at its home", { method: "link", path: `${live}Kept\\.txt$`, argument: 1 }],
  // open fault F9: the check omits the staging link.
  ["restore", "source moved to staging", { method: "rename", path: byteTemp, argument: 1 }],
  // open fault F9: abandoned Docs staging is not reported.
  ["replace", "Docs text staged", { method: "writeFile", path: stage }],
  // open fault F9: abandoned Docs staging is not reported.
  ["replace", "restore copy placed", { method: "copyFile", path: "^attachments/", argument: 1 }],
  // open fault F9: both abandoned sources escape cleanup and the check.
  ["replace", "new bytes staged", { method: "copyFile", path: byteTemp, argument: 1 }],
  // open fault F9: the old Docs staging file survives the startup mirror.
  [
    "replace",
    "new bytes renamed over old",
    { method: "rename", path: `${live}Brief\\.md$`, argument: 1 },
  ],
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
    if (indexed.has(path) || (region === "Trash" && kind === "folder")) continue;
    problems.push({
      path: `${region === "Trash" ? "Trash › " : ""}${path.split("/").join(" › ")}`,
      problem: "unknown",
    });
  }
  return problems;
}

const checkBoundary = (
  [operation, phase, boundary]: readonly [Operation, string, Boundary],
  open = false,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60_000);
    const sample = yield* fixture;
    const { files, sql, roleOf, upload, stateDir } = sample;
    const company = yield* roleOf("company");
    const destination = itemOf(yield* files.makeFolder(orgId, owner, company, "Destination")).id;
    const folder =
      operation === "folder move"
        ? itemOf(yield* files.makeFolder(orgId, owner, company, "Source")).id
        : company;
    const original = "person's original bytes";
    const item = (yield* upload(owner, folder, "Kept.txt", original)).id;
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
      folder,
    });
    // A missed stop point must not count as an open row's known fault: passing makes `fails: true` report it.
    if (missed !== undefined) {
      if (open) return;
      return yield* Effect.die(missed);
    }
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
      const committed =
        operation === "purge" && (phase === "hold reclaimed" || boundary.before === true);
      const kept = [...active, ...discarded].filter(([, , text]) => text === original);
      const indexed = rows.filter(({ sha }) => sha === hash(original));
      if (committed) {
        assert.deepStrictEqual(indexed, []);
        assert.deepStrictEqual(kept, []);
      } else {
        assert.isTrue(
          indexed.some(({ id }) => id === item),
          "The existing file keeps its id",
        );
        assert.isAtMost(indexed.length, operation === "copy" ? 2 : 1, "One row per intended copy");
        assert.lengthOf(kept, indexed.length, "One tree or Trash entry per intended copy");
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
        ...staging.flatMap(([path, kind]) =>
          kind === "file"
            ? [{ path: `Staging › ${path.split("/").slice(1).join(" › ")}`, problem: "unknown" }]
            : [],
        ),
      ];
      assert.deepStrictEqual(order(report.problems), order(expected));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.provide(fresh));

const testCases = (cases: ReadonlyArray<readonly [Operation, string, Boundary]>) =>
  cases.map((boundary) => ({ title: boundary.slice(0, 2).join(": "), boundary }));

it.effect.each(testCases(boundaries))("restart after $title", ({ boundary }) =>
  checkBoundary(boundary),
);

it.effect.each(testCases(openBoundaries))(
  "restart after $title",
  ({ boundary }) => checkBoundary(boundary, true),
  { fails: true },
);
