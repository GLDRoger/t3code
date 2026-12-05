import type { KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { DAY_MS, WEEK_MS } from "../durations.ts";

export interface BlockHit {
  readonly rule: string;
  readonly attempted: string;
  readonly place: string;
  readonly orgId: KinOrgId;
  readonly agentId?: string | undefined;
  readonly personId?: string | undefined;
  readonly wakeupId?: string | undefined;
}

/** Set while a read tool runs on a reader (`mcp/readTools.ts`), which records these after it. */
export const heldBlocks = Context.Reference<Array<BlockHit> | undefined>(
  "t3/kin/blocks/KinBlocks/heldBlocks",
  { defaultValue: () => undefined },
);

export const record = Effect.fn("KinBlocks.record")(
  function* (hit: BlockHit) {
    const held = yield* heldBlocks;
    if (held !== undefined) {
      held.push(hit);
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_gate_hits (at, rule, attempted, place, org_id, agent_id, person_id, wakeup_id)
      VALUES (${yield* Clock.currentTimeMillis}, ${hit.rule}, ${hit.attempted}, ${hit.place},
        ${hit.orgId}, ${hit.agentId ?? null}, ${hit.personId ?? null}, ${hit.wakeupId ?? null})`;
  },
  Effect.catchCause(() => Effect.logWarning("Avalon Flow couldn't record a blocked action")),
);

const top = Effect.fn("KinBlocks.top")(function* (orgId: KinOrgId, sinceDays: number) {
  const sql = yield* SqlClient.SqlClient;
  const since = (yield* Clock.currentTimeMillis) - Math.min(WEEK_MS, sinceDays * DAY_MS);
  return yield* sql<{ rule: string; attempted: string; place: string; count: number }>`
    SELECT rule, attempted, place, COUNT(*) AS count FROM kin_gate_hits
    WHERE org_id = ${orgId} AND at >= ${since}
    GROUP BY rule, attempted, place ORDER BY count DESC, rule, attempted, place`;
});

export class KinBlocks extends Context.Service<KinBlocks, Effect.Success<typeof make>>()(
  "t3/kin/blocks/KinBlocks",
) {}

const make = Effect.map(SqlClient.SqlClient, (sql) => ({
  record: (...args: Parameters<typeof record>) =>
    record(...args).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  top: (...args: Parameters<typeof top>) =>
    top(...args).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
}));

export const layer = Layer.effect(KinBlocks, make);
