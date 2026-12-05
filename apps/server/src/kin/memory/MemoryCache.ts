import { type KinMemoryItemId, type KinOrgId, type MemoryItemHead } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { readOwnerZone } from "../work/recordRows.ts";

export interface MemoryItem {
  readonly head: MemoryItemHead;
  readonly body: string;
}

export class MemoryHistoryError extends Schema.TaggedError<MemoryHistoryError>()(
  "MemoryHistoryError",
  { orgId: Schema.String, cause: Schema.Defect() },
) {}

export type OwnerTimeZone =
  | { readonly _tag: "zone"; readonly zone: string }
  | { readonly _tag: "invalid" }
  | { readonly _tag: "unavailable" };

export class MemoryCache extends Context.Service<
  MemoryCache,
  {
    readonly read: (
      orgId: KinOrgId,
      id: KinMemoryItemId,
    ) => Effect.Effect<void, MemoryHistoryError>;
    readonly readOwnerTimeZone: (orgId: KinOrgId) => Effect.Effect<OwnerTimeZone>;
    readonly ownerTimeZone: (orgId: KinOrgId) => Effect.Effect<string>;
    readonly lastReads: (
      orgId: KinOrgId,
    ) => Effect.Effect<Readonly<Record<string, number>>, MemoryHistoryError>;
  }
>()("t3/kin/memory/MemoryCache") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readOwnerTimeZone = Effect.fn("MemoryCache.readOwnerTimeZone")(function* (
    orgId: KinOrgId,
  ): Effect.fn.Return<OwnerTimeZone> {
    const result = yield* readOwnerZone(orgId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.result,
    );
    if (result._tag === "Failure") return { _tag: "unavailable" };
    if (result.success.source === "invalid") return { _tag: "invalid" };
    return { _tag: "zone", zone: result.success.zone };
  });
  return MemoryCache.of({
    readOwnerTimeZone,
    read: Effect.fn("MemoryCache.read")(function* (orgId, id) {
      const now = yield* Clock.currentTimeMillis;
      // Memory.readItem validates the item against this organization's committed snapshot.
      yield* sql`
        INSERT INTO kin_memory_reads (org_id, item_id, last_read_at)
        VALUES (${orgId}, ${id}, ${now})
        ON CONFLICT (org_id, item_id) DO UPDATE SET last_read_at = excluded.last_read_at
      `.pipe(
        Effect.mapError(toPersistenceSqlError("MemoryCache.read")),
        Effect.mapError((cause) => new MemoryHistoryError({ orgId, cause })),
      );
    }),
    ownerTimeZone: Effect.fn("MemoryCache.ownerTimeZone")(function* (orgId) {
      const result = yield* readOwnerZone(orgId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.result,
      );
      if (result._tag === "Failure") {
        yield* Effect.logWarning("Could not load memory owner time zone; using UTC", { orgId });
        return "UTC";
      }
      if (result.success.source === "invalid")
        yield* Effect.logWarning("Invalid owner time zone; using the host's zone", { orgId });
      return result.success.zone;
    }),
    lastReads: Effect.fn("MemoryCache.lastReads")(function* (orgId) {
      const rows = yield* sql<{ item_id: string; last_read_at: number }>`
        SELECT item_id, last_read_at FROM kin_memory_reads WHERE org_id = ${orgId} ORDER BY item_id
      `.pipe(
        Effect.mapError(toPersistenceSqlError("MemoryCache.lastReads")),
        Effect.mapError((cause) => new MemoryHistoryError({ orgId, cause })),
      );
      return Object.fromEntries(rows.map((row) => [row.item_id, row.last_read_at]));
    }),
  });
});

export const layer = Layer.effect(MemoryCache, make);
