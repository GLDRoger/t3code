import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { KinOrgId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as KinBlocks from "../blocks/KinBlocks.ts";
import { DAY_MS } from "../durations.ts";
import { runKinMigrations } from "../persistence/KinMigrations.ts";
import { blocksCommand } from "./blocksCommand.ts";

it.effect("prints grouped counts, scoped to a company and the requested days", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "kin-blocks-" });
    const state = path.join(base, "userdata");
    yield* fs.makeDirectory(state);
    const orgId = KinOrgId.make("kin-default");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runKinMigrations();
      yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Fixture', '1970-01-01'), ('other', 'Other', '1970-01-01')`;
      const { record } = yield* KinBlocks.KinBlocks;
      const hit = { orgId, rule: "role", attempted: "kin.example", place: "member" };
      yield* record(hit);
      yield* TestClock.adjust(3 * DAY_MS);
      yield* record(hit);
      yield* record(hit);
      yield* record({
        ...hit,
        rule: "tool.other_machine",
        attempted: "delegate_task",
        place: "owner",
      });
      yield* record({ ...hit, orgId: KinOrgId.make("other") });
    }).pipe(
      Effect.provide(
        KinBlocks.layer.pipe(
          Layer.provideMerge(
            NodeSqliteClient.layer({ filename: path.join(state, "statev2.sqlite") }),
          ),
        ),
      ),
    );
    yield* Command.runWith(blocksCommand, { version: "0.0.0" })([
      "--base-dir",
      base,
      "--days",
      "2",
    ]);
    assert.deepStrictEqual(yield* TestConsole.logLines, [
      "Rule\tAttempted\tWhere\tCount",
      "role\tkin.example\tmember\t2",
      "tool.other_machine\tdelegate_task\towner\t1",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestConsole.layer, NetService.layer))),
);
