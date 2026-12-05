import { assert, it } from "@effect/vitest";
import { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as KinBlocks from "./KinBlocks.ts";

it.effect("swallows an insert failure without changing the caller's refusal", () =>
  Effect.gen(function* () {
    const orgId = KinOrgId.make("fixture");
    const sqlFailure = yield* Effect.exit((yield* KinBlocks.KinBlocks).top(orgId, 1));
    assert.isTrue(Exit.isFailure(sqlFailure));
    const refusal = "fixture refusal";
    const result = yield* (yield* KinBlocks.KinBlocks)
      .record({ rule: "role", attempted: "kin.example", place: "member", orgId })
      .pipe(Effect.andThen(Effect.fail(refusal)), Effect.flip);
    assert.strictEqual(result, refusal);
  }).pipe(Effect.provide(KinBlocks.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
);
