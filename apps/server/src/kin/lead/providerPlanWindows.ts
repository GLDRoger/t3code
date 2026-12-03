import {
  type KinOrgId,
  type ModelSelection,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { windowLimitsModel } from "../../provider/claudeUsageLimits.ts";
import { shortHash } from "../shortHash.ts";

const MINUTE = 60_000;
const MAX_AGE = 30 * MINUTE;

export type PlanRoute = Pick<ModelSelection, "instanceId" | "model">;

const applies = (
  driver: ServerProvider["driver"],
  window: ServerProviderUsageWindow,
  model: string,
) => {
  if (window.modelIds !== undefined && !window.modelIds.includes(model)) return false;
  if (window.providerIds !== undefined && !window.providerIds.includes(model.split("/")[0] ?? ""))
    return false;

  switch (driver) {
    case "claudeAgent":
      return windowLimitsModel(window, model);
    case "opencode":
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    case "antigravity": {
      const bucket = window.id.match(/^(gemini|3p)-/)?.[1];
      return bucket === "gemini"
        ? model.startsWith("gemini-")
        : bucket === "3p" && /^(claude|gpt)-/.test(model);
    }
    case "cursor":
      return window.id !== "autoPercentUsed" || /^(auto|default|grok|composer)/.test(model);
    default:
      return true;
  }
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
    if ((kind !== "weekly" && kind !== "monthly") || !applies(provider.driver, window, model))
      return [];
    const resetsAt = Date.parse(window.resetsAt ?? "");
    if (!Number.isFinite(resetsAt) || resetsAt <= now || !Number.isFinite(usedPercent)) return [];
    return [{ kind, usedPercent, resetsAt, resetMinute: Math.floor(resetsAt / MINUTE) }];
  });

  return {
    accountKey: shortHash(JSON.stringify([orgId, provider.driver, identity]), 32),
    providerName:
      provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
    windows: windows.toSorted((a, b) => b.usedPercent - a.usedPercent),
  };
};
