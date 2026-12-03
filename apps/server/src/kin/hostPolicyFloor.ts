import { KIN_HOST_POLICY, type ManagedPolicyDocument } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { KinEnabled } from "./KinEnabled.ts";

export const policyFloor = {
  apply(installed: ManagedPolicyDocument | undefined): ManagedPolicyDocument {
    if (installed === undefined) return KIN_HOST_POLICY;
    return {
      ...installed,
      settings: { ...installed.settings, ...KIN_HOST_POLICY.settings },
      limits: {
        ...installed.limits,
        ...KIN_HOST_POLICY.limits,
        updates: { ...installed.limits?.updates, ...KIN_HOST_POLICY.limits.updates },
      },
    };
  },
  summarySource: "Avalon Flow's built-in policy",
  logSource: "Kin's built-in policy",
};

export const loadPolicyFloor = Effect.map(KinEnabled, ({ enabled }) =>
  enabled ? policyFloor.apply : undefined,
);
