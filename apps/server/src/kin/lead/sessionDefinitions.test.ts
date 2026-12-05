import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { KinWorkspace } from "../gendocs/workspace.ts";
import { runKinMigrations } from "../persistence/KinMigrations.ts";
import { readSessionDefinitions } from "./sessionDefinitions.ts";

it.effect("refuses to build session definitions when the owner zone read fails", () =>
  Effect.gen(function* () {
    yield* runKinMigrations();
    const sql = yield* SqlClient.SqlClient;
    const orgId = KinOrgId.make("fixture");
    yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES (${orgId}, 'Fixture', '2026-12-05')`;
    const read = readSessionDefinitions(orgId, "");
    expect(yield* read).toHaveProperty("zone");
    yield* sql`DROP TABLE kin_trigger_settings`;
    expect(isSqlError(yield* read.pipe(Effect.flip))).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.mock(KinWorkspace)({ recipes: () => Effect.succeed([]) }),
      ),
    ),
  ),
);
