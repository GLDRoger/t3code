import type { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import type { SensedFact } from "./senses/shared.ts";

const lastFacts = new Map<
  KinOrgId,
  { readonly at: number; readonly facts: ReadonlyArray<SensedFact> }
>();

/**
 * What the org's last tick sensed and when, for screens it moves; none once something its facts
 * read moved since (`senseAfresh`), so the next read senses afresh.
 */
export const lastTick = (orgId: KinOrgId) => lastFacts.get(orgId);

export const keepTick = (orgId: KinOrgId, at: number, facts: ReadonlyArray<SensedFact>) =>
  lastFacts.set(orgId, { at, facts });

/**
 * A change the pulse's own pass doesn't see (it moves only on Work changes and every 15 minutes):
 * open Needs attention and Tasks screens read again and sense afresh. A leaf, for callers the
 * pulse itself imports.
 */
export const senseAfresh = Effect.fn("KinPulse.senseAfresh")(function* (orgId: KinOrgId) {
  lastFacts.delete(orgId);
  yield* (yield* KinRefreshObserver).touch(orgId, "pulse");
});
