import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { KIN_STOP_PENDING_MAX_MS, kinStopsNow } from "../kinLive.ts";
import { kinStopsClock } from "./kinStopPending.ts";

const START = Date.parse("2026-11-26T09:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

describe("kinStopsClock", () => {
  it("moves on once as each pending Stop runs out, then holds no timer", () => {
    vi.useFakeTimers({ now: START });
    const stops = new Map([
      ["w1", "stopping" as const],
      ["w2", "stopping" as const],
    ]);
    const pressedAt = new Map([
      ["w1", START],
      ["w2", START + 4_000],
    ]);
    const clock = kinStopsClock(stops, pressedAt);
    const listener = vi.fn();
    const leave = clock.subscribe(listener);
    const shown = () => [...kinStopsNow(stops, pressedAt, clock.getSnapshot()).stops.values()];

    vi.advanceTimersByTime(KIN_STOP_PENDING_MAX_MS - 1);
    expect(listener).not.toHaveBeenCalled();
    expect(shown()).toEqual(["stopping", "stopping"]);

    vi.advanceTimersByTime(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(["idle", "stopping"]);

    vi.advanceTimersByTime(4_000);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(shown()).toEqual(["idle", "idle"]);
    expect(vi.getTimerCount()).toBe(0);
    leave();
  });

  it("stops its timer when left", () => {
    vi.useFakeTimers({ now: START });
    const clock = kinStopsClock(new Map([["w1", "stopping"]]), new Map([["w1", START]]));
    const listener = vi.fn();
    clock.subscribe(listener)();
    vi.advanceTimersByTime(KIN_STOP_PENDING_MAX_MS);
    expect(listener).not.toHaveBeenCalled();
  });
});
