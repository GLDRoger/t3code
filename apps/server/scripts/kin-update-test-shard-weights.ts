import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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

class NoKinShardWeights extends Schema.TaggedError<
  NoKinShardWeights,
  { readonly brand: unique symbol }
>()("NoKinShardWeights", { message: Schema.String }) {}

const command = Command.make(
  "kin-update-test-shard-weights",
  { report: Argument.String("report") },
  Effect.fn("kinUpdateTestShardWeights")(function* ({ report }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serverDir = yield* path
      .fromFileUrl(new URL("..", import.meta.url))
      .pipe(Effect.flatMap(fs.realPath));
    const git = (args: readonly string[]) =>
      spawner.string(ChildProcess.make("git", args, { cwd: serverDir }));
    // Needs both git remotes fetched: `upstream` (T3's repository) and `mine` (ours).
    const upstream = (yield* git(["merge-base", "upstream/main", "mine/main"])).trim();
    if (!/^[0-9a-f]{40,64}$/.test(upstream)) {
      return yield* new NoKinShardWeights({
        message: "Fetch the `upstream` and `mine` git remotes first: no shared commit was found.",
      });
    }
    const upstreamPaths = new Set(
      (yield* git(["ls-tree", "-r", "--name-only", "-z", upstream, "--", "."])).split("\0"),
    );
    const { testResults } = yield* fs.readFileString(report).pipe(Effect.flatMap(decodeReport));
    const entries = testResults
      .map(({ name, startTime, endTime }) => ({
        key: path.relative(serverDir, name).replaceAll("\\", "/"),
        seconds: Math.max(0.5, Math.round((endTime - startTime) / 100) / 10),
      }))
      .filter(
        ({ key }) =>
          key !== "" &&
          key !== ".." &&
          !key.startsWith("../") &&
          !path.isAbsolute(key) &&
          (key.startsWith("src/kin/") || !upstreamPaths.has(key)),
      )
      .toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ key, seconds }) => [key, seconds] as const);
    if (entries.length === 0) {
      return yield* new NoKinShardWeights({
        message: "No Kin test files in this checkout match the report.",
      });
    }
    const weights = Object.fromEntries(entries);
    const json = yield* encodeWeights(weights);
    yield* fs.writeFileString(
      path.join(serverDir, "src/testUtils/kinShardWeights.json"),
      `${json}\n`,
    );
    yield* Console.log(`Recorded ${Object.keys(weights).length} Kin test shard weights.`);
  }),
).pipe(Command.withDescription("Refresh Kin shard weights from a full server Vitest JSON report."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
