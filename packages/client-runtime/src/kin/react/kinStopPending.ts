// @effect-diagnostics globalTimers:off - A render clock for a React hook, outside an Effect runtime.

import { useMemo, useSyncExternalStore } from "react";

import { kinStopsNow, type KinStopState } from "../kinLive.ts";
import { kinNowMs } from "../kinNow.ts";

/**
 * Now, for one set of stops: read when made, on subscribe if a pending Stop ran out meanwhile, and
 * by a one-shot timer as each pending Stop runs out. Now is the snapshot so the composer's view
 * changes with it.
 */
export function kinStopsClock(
  stops: ReadonlyMap<string, KinStopState>,
  pressedAt: ReadonlyMap<string, number>,
) {
  let now = kinNowMs();
  return {
    getSnapshot: () => now,
    subscribe: (listener: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Armed from the time it runs, so a late subscribe never stretches the window.
      const arm = () => {
        const ends = kinStopsNow(stops, pressedAt, now).ends;
        if (ends === null) return;
        timer = setTimeout(() => {
          now = Math.max(kinNowMs(), ends);
          arm();
          listener();
        }, ends - kinNowMs());
      };
      const ends = kinStopsNow(stops, pressedAt, now).ends;
      if (ends !== null && kinNowMs() >= ends) {
        now = kinNowMs();
        listener();
      }
      arm();
      return () => clearTimeout(timer);
    },
  };
}

/** Per wake-up, only the latest Stop press's answer counts: an earlier press's refusal reads as sent. */
export function kinLatestStop() {
  const latest = new Map<string, Promise<boolean>>();
  return (wakeupId: string, sent: Promise<boolean>) => {
    latest.set(wakeupId, sent);
    return sent.then((ok) => ok || latest.get(wakeupId) !== sent);
  };
}

/** `kinStopsNow` for the composer, rendered again when each pending Stop runs out. */
export function useKinStopsNow(
  stops: ReadonlyMap<string, KinStopState>,
  pressedAt: ReadonlyMap<string, number>,
): ReadonlyMap<string, KinStopState> {
  const clock = useMemo(() => kinStopsClock(stops, pressedAt), [stops, pressedAt]);
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  return kinStopsNow(stops, pressedAt, now).stops;
}
