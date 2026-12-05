// @effect-diagnostics nodeBuiltinImport:off -- the restart points at the same real temporary tree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { DAY, failure, filesTest, itemOf, orgId, owner, setup } from "./files.testkit.ts";
import { make } from "./KinFiles.ts";

const test = filesTest();

const wallShift = Effect.fnUntraced(function* (offset: number) {
  const clock = yield* Clock.Clock;
  return {
    ...clock,
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + offset,
    currentTimeMillis: Effect.map(clock.currentTimeMillis, (now) => now + offset),
  };
});

test("a host starting a year ahead does not purge Trash on its first sweep", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, stateDir } = yield* setup;
    const file = yield* upload(owner, yield* roleOf("company"), "Ledger.txt", "draft");
    yield* files.trash(orgId, owner, [file.id]);
    const jumped = yield* wallShift(365 * DAY);
    const restarted = yield* make({
      stateDir,
      attachmentsDir: NodePath.join(stateDir, "attachments"),
    }).pipe(Effect.provideService(Clock.Clock, jumped));
    const sweep = restarted.purgeExpired(orgId);
    assert.strictEqual(yield* sweep.pipe(Effect.provideService(Clock.Clock, jumped)), 0);
    yield* TestClock.adjust(23 * (DAY / 24));
    assert.strictEqual(yield* sweep.pipe(Effect.provideService(Clock.Clock, jumped)), 0);
    assert.isDefined((yield* restarted.get(orgId, owner, { id: file.id })).item.trashed);
    yield* TestClock.adjust(31 * DAY);
    assert.strictEqual(yield* sweep, 1);
  }));

test("a wall jump during uptime does not advance Trash retirement; a backward jump delays it", () =>
  Effect.gen(function* () {
    const { files, roleOf, upload, onDisk } = yield* setup;
    const folder = itemOf(yield* files.makeFolder(orgId, owner, yield* roleOf("company"), "Notes"));
    const file = yield* upload(owner, folder.id, "Draft.txt", "draft");
    yield* files.trash(orgId, owner, [folder.id]);
    const sweep = files.purgeExpired(orgId);
    yield* TestClock.adjust(29 * DAY);
    assert.strictEqual(
      yield* sweep.pipe(Effect.provideService(Clock.Clock, yield* wallShift(365 * DAY))),
      0,
    );
    yield* TestClock.adjust(2 * DAY);
    assert.strictEqual(
      yield* sweep.pipe(Effect.provideService(Clock.Clock, yield* wallShift(-5 * DAY))),
      0,
    );
    assert.strictEqual(yield* sweep, 1);
    assert.isFalse(NodeFS.existsSync(onDisk("Found on the computer")), "expiry kept a known child");
    assert.strictEqual(
      (yield* failure(files.get(orgId, owner, { id: file.id }))).reason,
      "not_found",
    );
    assert.isEmpty((yield* files.list(orgId, owner, { view: "trash" })).items);
  }));
