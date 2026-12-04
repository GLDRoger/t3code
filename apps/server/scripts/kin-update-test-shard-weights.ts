// Refresh from our Test Server jobs (ubuntu-24.04, concurrency 2), not local timings.
// node apps/server/scripts/kin-update-test-shard-weights.ts /path/to/Test_Server_*.txt
// Run from the repo root. Uncached Vitest JSON reports (.json) also work; keep them
// separate because JSON measures test intervals, not the full Vitest Duration.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import { executedFileSeconds } from "../../../scripts/lib/kin-shard-timings.ts";
import { shardedTestFiles } from "../../../scripts/lib/sharded-tests.ts";

const decodeReport = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      testResults: Schema.NonEmptyArray(
        Schema.Struct({ name: Schema.String, startTime: Schema.Finite, endTime: Schema.Finite }),
      ),
    }),
  ),
);

const encodeWeights = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite), { space: 2 }),
);

class InvalidShardTimings extends Schema.TaggedError<
  InvalidShardTimings,
  { readonly brand: unique symbol }
>()("InvalidShardTimings", { message: Schema.String }) {}

const command = Command.make(
  "kin-update-test-shard-weights",
  { inputs: Argument.String("inputs").pipe(Argument.atLeast(1)) },
  Effect.fn("kinUpdateTestShardWeights")(function* ({ inputs }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverDir = yield* path
      .fromFileUrl(new URL("..", import.meta.url))
      .pipe(Effect.flatMap(fs.realPath));
    const discovered = yield* Effect.tryPromise({
      try: () => shardedTestFiles(serverDir, "1/1"),
      catch: (cause) =>
        new InvalidShardTimings({ message: `Could not discover server tests: ${String(cause)}` }),
    });
    const keys = new Set(
      discovered.map((file) => path.relative(serverDir, file).replaceAll("\\", "/")),
    );
    const jsonInput = inputs[0]?.endsWith(".json");
    if (!inputs.every((file) => file.endsWith(jsonInput ? ".json" : ".txt"))) {
      return yield* new InvalidShardTimings({
        message: "Pass only .txt CI logs or only uncached .json Vitest reports.",
      });
    }
    const samples = new Map<string, number[]>();
    const record = (key: string, seconds: number) => {
      if (!keys.has(key) || !Number.isFinite(seconds) || seconds <= 0) return;
      const prior = samples.get(key);
      if (prior) prior.push(seconds);
      else samples.set(key, [seconds]);
    };
    for (const input of new Set(inputs.map((file) => path.resolve(file)))) {
      const contents = yield* fs.readFileString(input);
      if (jsonInput) {
        const report = yield* decodeReport(contents);
        for (const { name, startTime, endTime } of report.testResults) {
          const normalized = name.replaceAll("\\", "/");
          const marker = "apps/server/";
          const key = normalized.includes(marker)
            ? normalized.slice(normalized.lastIndexOf(marker) + marker.length)
            : normalized;
          record(key, (endTime - startTime) / 1000);
        }
      } else {
        for (const [key, seconds] of executedFileSeconds(contents)) record(key, seconds);
      }
    }
    const missing = [...keys].filter((key) => !samples.has(key)).sort();
    if (keys.size === 0 || missing.length > 0) {
      return yield* new InvalidShardTimings({
        message:
          `Measured ${samples.size}/${keys.size} server test files; weights unchanged.` +
          (missing.length === 0 ? "" : ` Missing:\n${missing.join("\n")}`),
      });
    }
    const weights = Object.fromEntries(
      [...samples.keys()].sort().map((key) => {
        const values = samples.get(key)!.sort((a, b) => a - b);
        const median =
          (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) /
          2;
        return [key, Number(median.toFixed(3))] as const;
      }),
    );
    const json = yield* encodeWeights(weights);
    yield* fs.writeFileString(
      path.join(serverDir, "src/testUtils/kinShardWeights.json"),
      `${json}\n`,
    );
    yield* Console.log(
      `Recorded ${samples.size} server test shard weights from ${[...samples.values()].reduce((sum, values) => sum + values.length, 0)} executed-file samples.`,
    );
  }),
).pipe(Command.withDescription("Refresh server shard weights from GitHub CI timings."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
