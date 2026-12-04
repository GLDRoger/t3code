import { useSyncExternalStore } from "react";

import { deadlineStore } from "../../clock.ts";
import { kinStopsNow, type KinStopState } from "../kinLive.ts";
import { kinClockOffsetMs, kinNowMs } from "../kinNow.ts";

/** `kinStopsNow` for the composer, rendered again once when the next pending Stop runs out. */
export function useKinStopsNow(
  stops: ReadonlyMap<string, KinStopState>,
  pressedAt: ReadonlyMap<string, number>,
): ReadonlyMap<string, KinStopState> {
  const now = kinNowMs();
  const { ends } = kinStopsNow(stops, pressedAt, now);
  const store = deadlineStore(ends === null ? null : ends - kinClockOffsetMs());
  const passed = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return kinStopsNow(stops, pressedAt, passed && ends !== null ? Math.max(now, ends) : now).stops;
}
