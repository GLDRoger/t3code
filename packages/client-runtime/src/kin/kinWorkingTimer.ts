import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { mFallback, msg, type M } from "gt-i18n";

import { toServerClock } from "../clock.ts";

/** How long work started at `startIso` has run, by the host's clock: "45s", "1m 5s". */
export function formatWorkingTimer(
  startIso: string,
  environmentId: EnvironmentId,
  clientNowMs: number,
  resolve: M = mFallback,
): string {
  const startedAtMs = Date.parse(startIso);
  const seconds = Number.isFinite(startedAtMs)
    ? Math.max(0, Math.floor((toServerClock(environmentId, clientNowMs) - startedAtMs) / 1000))
    : 0;
  return seconds < 60 ? resolve(msg`${{ seconds }}s`) : formatDuration(seconds * 1_000, resolve);
}
