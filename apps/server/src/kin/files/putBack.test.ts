// @effect-diagnostics nodeBuiltinImport:off -- the tests replace and inspect files in the real tree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { diskSettled } from "./core.ts";
import {
  batchOf,
  coOwner,
  failure,
  filesTest,
  itemOf,
  member,
  orgId,
  owner,
  planOf,
  ravi,
  setup,
} from "./files.testkit.ts";

const test = filesTest();
const read = (path: string) =>
  NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : undefined;

const holdLink = (target: string) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const link = NodeFS.promises.link.bind(NodeFS.promises);
  let held = false;
  const spy = vi.spyOn(NodeFS.promises, "link").mockImplementation(async (from, to) => {
    if (!held && to === target) {
      held = true;
      started.resolve();
      await release.promise;
    }
    await link(from, to);
  });
  return { started, release, spy };
};

const moveSample = Effect.gen(function* () {
  const sample = yield* setup;
  const { files, roleOf, upload } = sample;
  const company = yield* roleOf("company");
  const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
  const a = yield* upload(owner, company, "A.txt", "alpha");
  const b = yield* upload(owner, company, "B.txt", "bravo");
  return { ...sample, company, dest, a, b };
});

describe("Files puts back a failed change", () => {
  test("R-1. a landed move survives Trash and Empty Trash after a failed batch", () =>
    Effect.gen(function* () {
      const { files, company, dest, a, b, onDisk } = yield* moveSample;
      const gate = holdLink(onDisk("Company", "Dest", "B.txt"));
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(move))._tag, "Failure");
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      itemOf(yield* files.trash(orgId, owner, [dest.id]));
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 1), { removed: 1 });
      const live = (yield* files.get(orgId, owner, { id: a.id })).item;
      assert.strictEqual(live.parentId, company);
      assert.isUndefined(live.trashed);
      assert.strictEqual(
        read(onDisk("Company", "A.txt")),
        "alpha",
        "Empty Trash took a live file's bytes",
      );
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
    }));

  test("R-2. a failed move leaves a later owners-only file at its own path", () =>
    Effect.gen(function* () {
      const { files, company, dest, a, b, upload, onDisk, roleOf } = yield* moveSample;
      const gate = holdLink(onDisk("Company", "Dest", "B.txt"));
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(move))._tag, "Failure");
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      itemOf(yield* files.rename(orgId, owner, dest.id, "Old"));
      const fresh = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      itemOf(yield* files.setAudience(orgId, owner, fresh.id, "owners"));
      const secretId = (yield* upload(owner, fresh.id, "A.txt", "owners only")).id;
      assert.isUndefined(yield* files.bytesFor(orgId, member, secretId));
      const copied = itemOf(yield* files.copy(orgId, member, [a.id], yield* roleOf("unfiled")));
      const served = yield* files.bytesFor(orgId, member, copied.id);
      assert.strictEqual(served?._tag === "bytes" ? read(served.path) : undefined, "alpha");
      assert.strictEqual(
        read(onDisk("Company", "Dest", "A.txt")),
        "owners only",
        "put-back took a later file",
      );
      assert.strictEqual(read(onDisk("Company", "A.txt")), "alpha");
    }));

  test("a hung put-back has a deadline and later changes wait interruptibly for it", () =>
    Effect.gen(function* () {
      const { files, dest, a, b, onDisk } = yield* moveSample;
      const original = onDisk("Company", "A.txt");
      const back = Promise.withResolvers<void>();
      const releaseBack = Promise.withResolvers<void>();
      const forward = Promise.withResolvers<void>();
      const releaseForward = Promise.withResolvers<void>();
      const target = onDisk("Company", "Dest", "B.txt");
      const link = NodeFS.promises.link.bind(NodeFS.promises);
      const spy = vi.spyOn(NodeFS.promises, "link").mockImplementation(async (from, to) => {
        if (to === target) {
          forward.resolve();
          await releaseForward.promise;
        } else if (to === original) {
          back.resolve();
          await releaseBack.promise;
        }
        await link(from, to);
      });
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.promise(() => forward.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Effect.promise(() => back.promise);

        const answer = yield* Fiber.join(move).pipe(
          Effect.timeoutOrElse({
            duration: "31 seconds",
            orElse: () => Effect.undefined,
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("31 seconds");
        const reply = yield* Fiber.join(answer);
        assert.isDefined(reply, "the move should answer while the put-back hangs");
        assert.include(reply?.message, "didn't finish in time");
        yield* Fiber.interrupt(move);

        const cancelled = yield* files.own
          .lockedChange(Effect.void)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(cancelled);
        assert.strictEqual((yield* Fiber.await(cancelled))._tag, "Failure");

        let laterRan = false;
        const later = yield* files.own
          .lockedChange(
            Effect.sync(() => {
              laterRan = true;
              return read(original);
            }),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        assert.isFalse(laterRan, "a later change ran before the put-back finished");
        yield* TestClock.adjust("31 seconds");
        const unanswered = yield* Fiber.await(later).pipe(
          Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.undefined }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        const waited = yield* Fiber.join(unanswered);
        assert.isDefined(waited, "a later change should answer while the put-back still hangs");
        assert.strictEqual(waited?._tag, "Failure");
        assert.isFalse(laterRan, "a later change ran while the put-back still hung");

        releaseBack.resolve();
        releaseForward.resolve();
        const after = yield* files.own.lockedChange(Effect.sync(() => read(original)));
        assert.strictEqual(after, "alpha");
      } finally {
        releaseBack.resolve();
        releaseForward.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
    }));

  test("a timed-out folder copy removes its new folder after the late file goes back", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const box = itemOf(yield* files.makeFolder(orgId, owner, company, "Box"));
      yield* upload(owner, box.id, "In.txt", "inner");
      const target = onDisk("Company", "Dest", "Box", "In.txt");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      const spy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (path, options) => {
        if (NodeFS.existsSync(target)) {
          started.resolve();
          await release.promise;
        }
        await rm(path, options);
      });
      try {
        const copy = yield* files.copy(orgId, owner, [box.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.await(copy))._tag, "Failure");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
      const copied = itemOf(yield* files.copy(orgId, owner, [box.id], dest.id));
      assert.strictEqual(copied.name, "Box");
      assert.strictEqual(read(target), "inner");
    }));

  test("a late move removes its extra link before the destination can be recreated", () =>
    Effect.gen(function* () {
      const { files, company, dest, a, b, onDisk } = yield* moveSample;
      const target = onDisk("Company", "Dest", "B.txt");
      const gate = holdLink(target);
      try {
        const move = yield* files.move(orgId, owner, [a.id, b.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.await(move))._tag, "Failure");
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      itemOf(yield* files.rename(orgId, owner, dest.id, "Old"));
      const fresh = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      itemOf(yield* files.setAudience(orgId, owner, fresh.id, "owners"));
      assert.strictEqual(read(onDisk("Company", "B.txt")), "bravo");
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
      assert.isUndefined(read(target));
    }));

  test("making a role folder recreates its missing parent on disk", () =>
    Effect.gen(function* () {
      const { files, roleOf, onDisk } = yield* setup;
      yield* roleOf("money.bills");
      NodeFS.rmdirSync(onDisk("Money", "Bills and receipts"));
      const month = yield* files.folderFor(orgId, "money.bills:2026-12");
      assert.strictEqual((yield* files.get(orgId, owner, { id: month })).item.name, "2026-12");
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
    }));

  test("put-back leaves a replacement inode in place", () =>
    Effect.gen(function* () {
      const { files, dest, a, b, onDisk } = yield* moveSample;
      const target = onDisk("Company", "Dest", "A.txt");
      const replacement = onDisk("Company", "Replacement.txt");
      NodeFS.writeFileSync(replacement, "replacement");
      const gate = holdLink(onDisk("Company", "Dest", "B.txt"));
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        NodeFS.renameSync(target, onDisk("Company", "Original.txt"));
        NodeFS.renameSync(replacement, target);
        move.interruptUnsafe();
        assert.strictEqual((yield* Fiber.await(move))._tag, "Failure");
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      assert.strictEqual(read(target), "replacement", "put-back took a replacement inode");
      assert.isUndefined(read(onDisk("Company", "A.txt")));
      assert.deepInclude((yield* files.check(orgId, owner)).problems, {
        id: a.id,
        path: "Company › A.txt",
        problem: "missing",
      });
      assert.deepInclude((yield* files.check(orgId, owner)).problems, {
        path: "Company › Dest › A.txt",
        problem: "unknown",
      });
    }));

  test("put-back leaves even the original inode under a replacement parent", () =>
    Effect.gen(function* () {
      const { files, dest, a, b, onDisk } = yield* moveSample;
      const folder = onDisk("Company", "Dest");
      const target = NodePath.join(folder, "A.txt");
      const gate = holdLink(NodePath.join(folder, "B.txt"));
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        NodeFS.renameSync(folder, onDisk("Company", "Original"));
        NodeFS.mkdirSync(folder);
        NodeFS.linkSync(onDisk("Company", "Original", "A.txt"), target);
        move.interruptUnsafe();
        assert.strictEqual((yield* Fiber.await(move))._tag, "Failure");
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      assert.strictEqual(read(target), "alpha", "put-back crossed into a replacement parent");
      assert.isUndefined(read(onDisk("Company", "A.txt")));
    }));

  test("an interrupted move puts back a landed file under its renamed parent before answering", () =>
    Effect.gen(function* () {
      const { files, company, dest, b, upload, onDisk } = yield* moveSample;
      const folder = itemOf(yield* files.makeFolder(orgId, owner, company, "Original"));
      const a = yield* upload(owner, folder.id, "Under.txt", "under");
      itemOf(yield* files.rename(orgId, owner, folder.id, "Renamed"));
      const gate = holdLink(onDisk("Company", "Dest", "B.txt"));
      try {
        const move = yield* files
          .move(orgId, owner, [a.id, b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => gate.started.promise);
        move.interruptUnsafe();
        assert.strictEqual((yield* Fiber.await(move))._tag, "Failure");
        assert.strictEqual((yield* files.get(orgId, owner, { id: a.id })).item.parentId, folder.id);
        assert.strictEqual(
          read(onDisk("Company", "Renamed", "Under.txt")),
          "under",
          "disk still disagrees with the row after failure",
        );
        assert.isUndefined(read(onDisk("Company", "Dest", "Under.txt")));
      } finally {
        gate.release.resolve();
        yield* diskSettled;
        gate.spy.mockRestore();
      }
      assert.deepStrictEqual((yield* files.check(orgId, owner)).problems, []);
    }));

  test("a late put-back also leaves a replacement inode in place", () =>
    Effect.gen(function* () {
      const { files, dest, b, onDisk } = yield* moveSample;
      const target = onDisk("Company", "Dest", "B.txt");
      const original = onDisk("Company", "B.txt");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const unlink = NodeFS.promises.unlink.bind(NodeFS.promises);
      const spy = vi.spyOn(NodeFS.promises, "unlink").mockImplementation(async (path) => {
        if (NodeFS.existsSync(target) && !NodeFS.existsSync(original)) {
          started.resolve();
          await release.promise;
        }
        return unlink(path);
      });
      try {
        const move = yield* files
          .move(orgId, owner, [b.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(move))._tag, "Failure");
        NodeFS.renameSync(target, onDisk("Company", "Original.txt"));
        NodeFS.writeFileSync(target, "replacement");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.strictEqual(read(target), "replacement", "late put-back took a replacement inode");
      assert.strictEqual(read(onDisk("Company", "Original.txt")), "bravo");
      assert.isUndefined(read(original));
    }));

  const demotedDuring = Effect.fnUntraced(function* (operation: "label" | "undo") {
    const { files, sql, roleOf, upload } = yield* setup;
    const company = yield* roleOf("company");
    const draft = yield* upload(owner, company, "Draft.txt", "draft");
    const batch = batchOf(yield* files.label(orgId, owner, draft.id, "owners"));
    const tap = (plan?: string) =>
      operation === "label"
        ? files.label(orgId, coOwner, draft.id, null, plan)
        : files.undo(orgId, coOwner, batch, plan);
    const asked = yield* tap();
    yield* sql`CREATE TRIGGER demote_after_tap AFTER UPDATE OF used_at ON kin_file_plans
          BEGIN UPDATE kin_people SET access = 'member' WHERE person_id = 'ravi'; END`;
    const demoted = yield* failure(tap(planOf(asked)));
    const [person] = yield* sql<{
      access: string;
    }>`SELECT access FROM kin_people WHERE person_id = ${ravi}`;
    assert.strictEqual(person?.access, "member");
    const plain = yield* failure(tap());
    assert.strictEqual(plain.reason, "not_found");
    assert.deepStrictEqual(demoted, plain);
  });
  test("R-4. a co-owner demoted during label gets the same error as a member", () =>
    demotedDuring("label"));
  test("R-4. a co-owner demoted during undo gets the same error as a member", () =>
    demotedDuring("undo"));
});
