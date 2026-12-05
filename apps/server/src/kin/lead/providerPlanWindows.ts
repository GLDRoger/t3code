import {
  type KinOrgId,
  type ModelSelection,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { windowLimitsModel } from "../../provider/claudeUsageLimits.ts";
import { DAY_MS, MINUTE_MS } from "../durations.ts";
import { shortHash } from "../shortHash.ts";

// Usage within a window only rises, and unattended readings refresh only at startup or during turns.
const MAX_AGE = DAY_MS;

export type PlanRoute = Pick<ModelSelection, "instanceId" | "model">;

const applies = (
  provider: ServerProvider,
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
  model: string,
  now: number,
) => {
  if (provider.driver === "claudeAgent" && !windowLimitsModel(window, model)) return false;

  // Probe the admission rule for scope, not exhaustion; keep noncandidate plan rows for Codex seats.
  const candidate = { ...window, usedPercent: 100 };
  const windows = limits.windows.map((row) =>
    row === window ? candidate : { ...row, usedPercent: 0 },
  );
  const exhausted = (rows: ServerProviderUsageWindow[]) =>
    exhaustedUsageWindow({ ...provider, usageLimits: { ...limits, windows: rows } }, now, model);
  if (provider.driver === "cursor") {
    // Auto routes are blocked with both pools exhausted, but not with only the API pool exhausted.
    if (candidate.id === "autoPercentUsed") {
      const api = { ...candidate, id: "apiPercentUsed" };
      return exhausted([api, ...windows]) !== undefined && exhausted([api]) === undefined;
    }
    // The overall billing-cycle row applies on either route, though it never gates admission.
    if (candidate.id === "totalPercentUsed") {
      windows.unshift(
        { ...candidate, id: "autoPercentUsed" },
        { ...candidate, id: "apiPercentUsed" },
      );
      return exhausted(windows) !== undefined;
    }
  }
  return exhausted(windows) === candidate;
};

export const providerPlanReading = (
  orgId: KinOrgId,
  provider: ServerProvider | undefined,
  model: string,
  now: number,
) => {
  const limits = provider?.usageLimits;
  if (
    provider === undefined ||
    !provider.enabled ||
    provider.auth.status === "unauthenticated" ||
    limits === undefined ||
    limits.unavailable !== undefined ||
    limits.needsUsageAccess === true
  )
    return undefined;

  const checkedAt = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt > now || now - checkedAt > MAX_AGE) return undefined;

  const email =
    provider.auth.status === "authenticated"
      ? provider.auth.email?.trim().toLowerCase()
      : undefined;
  const identity =
    limits.credentialFingerprint === undefined
      ? email
        ? ["email", email, provider.auth.workspaceId ?? null]
        : undefined
      : ["credential", limits.credentialFingerprint];
  if (identity === undefined) return undefined;

  const windows = limits.windows.flatMap((window) => {
    const { kind, usedPercent } = window;
    if ((kind !== "weekly" && kind !== "monthly") || !applies(provider, limits, window, model, now))
      return [];
    const resetsAt = Date.parse(window.resetsAt ?? "");
    if (!Number.isFinite(resetsAt) || resetsAt <= now || !Number.isFinite(usedPercent)) return [];
    const resetMinute = Math.round(resetsAt / MINUTE_MS);
    return [{ kind, usedPercent, resetsAt: resetMinute * MINUTE_MS, resetMinute }];
  });

  return {
    accountKey: shortHash(JSON.stringify([orgId, provider.driver, identity]), 32),
    providerName:
      provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
    windows: windows.toSorted((a, b) => b.usedPercent - a.usedPercent),
  };
};
