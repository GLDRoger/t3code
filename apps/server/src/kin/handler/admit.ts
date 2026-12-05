import type { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as KinBudget from "../lead/KinBudget.ts";
import { isOrgPaused } from "../lead/orgState.ts";

export const admit = Effect.fn("KinHandler.admit")(function* <A>(
  orgId: KinOrgId,
  lead: A | undefined,
  priority: "P1" | "P2",
) {
  const budget = yield* KinBudget.KinBudget;
  const allowed = yield* budgetAllows(budget, orgId, lead, priority);
  if (yield* isOrgPaused(orgId)) return "Avalon Flow is paused.";
  if (lead === undefined) return "there is no agent to run it.";
  if (!allowed) return "today's budget is used up.";
  return undefined;
});

export const budgetAllows = Effect.fn("KinHandler.budgetAllows")(function* (
  budget: KinBudget.KinBudget["Service"],
  orgId: KinOrgId,
  lead: unknown,
  priority: "P1" | "P2",
) {
  return (
    lead !== undefined &&
    (yield* budget.admit(orgId, priority).pipe(
      Effect.tap((admission) =>
        admission.allowed ? Effect.void : budget.notifyOwner(orgId, "org"),
      ),
      Effect.map((admission) => admission.allowed),
      Effect.orElseSucceed(() => false),
    ))
  );
});
