import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { database, fixture, probeNames, tree } from "./model/fixture.testkit.ts";
import { replay, type Divergence } from "./model/replay.testkit.ts";
import { generate, type Command } from "./model/spec.testkit.ts";
import { member, orgId, owner } from "./files.testkit.ts";
import { nameKey, suffixed } from "./names.ts";

const fresh = database();
const run = (commands: ReadonlyArray<Command>) => replay(commands).pipe(Effect.provide(fresh));

const shrink = (commands: ReadonlyArray<Command>, fault: Divergence) =>
  Effect.gen(function* () {
    let smaller = commands.slice(0, fault.index);
    let mismatch = fault;
    for (let width = Math.ceil(smaller.length / 2); width >= 1; width = Math.floor(width / 2)) {
      for (let start = 0; start < smaller.length;) {
        const trial = [...smaller.slice(0, start), ...smaller.slice(start + width)];
        const found = yield* run(trial);
        if (
          found?.error.area === fault.error.area &&
          trial[found.index - 1]?.op === commands[fault.index - 1]?.op
        ) {
          smaller = trial.slice(0, found.index);
          mismatch = found;
          start = 0;
        } else start += width;
      }
    }
    return { smaller, mismatch };
  });

const seedCheck = (seed: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60_000);
    const commands = generate(seed);
    const failure = yield* run(commands);
    if (failure === undefined) return;
    const { smaller, mismatch } = yield* shrink(commands, failure);
    throw new Error(
      `Files seed ${seed}\n${JSON.stringify(smaller, null, 2)}\n${mismatch.error.message}`,
    );
  });

const seeds = (selection: string | undefined) => {
  // Together these reach every outcome kind seeds 1-500 reach, including a successful Restore and Undo.
  if (selection === undefined) return [161, 320, 453, 159];
  const match = /^(\d+)(?:-(\d+))?$/.exec(selection);
  if (match === null) throw new Error("KIN_FILES_SEEDS expects a seed or an inclusive range");
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  if (start > end || !Number.isSafeInteger(end) || end > 0xffffffff)
    throw new Error("KIN_FILES_SEEDS expects increasing unsigned 32-bit integers");
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
};

it.effect.each(seeds(process.env.KIN_FILES_SEEDS))(
  "Files agrees with the model for seed %i",
  seedCheck,
);

it.effect("keeps portable spellings separate without losing either upload", () =>
  Effect.gen(function* () {
    const sample = yield* fixture;
    const { files, roleOf, upload, onDisk } = sample;
    const company = yield* roleOf("company");
    for (const probe of probeNames(sample.stateDir).slice(0, 2)) {
      assert.deepStrictEqual(
        probe.listed.map((name) => name.normalize("NFC")),
        [probe.first],
      );
      const first = yield* upload(owner, company, probe.first, "First");
      const second = yield* upload(member, company, probe.other, "Second");
      const byContents = new Map(tree(onDisk("Company")).map(([name, , text]) => [text, name]));
      const foldsInFiles = nameKey(probe.first) === nameKey(probe.other);
      assert.notStrictEqual(first.id, second.id);
      assert.strictEqual(byContents.get("First"), probe.first);
      assert.strictEqual(
        byContents.get("Second"),
        probe.aliases || foldsInFiles
          ? suffixed(probe.other.normalize("NFC"), second.id)
          : probe.other.normalize("NFC"),
      );
      yield* files.trash(orgId, owner, [first.id, second.id]);
    }
  }).pipe(Effect.provide(fresh)),
);
