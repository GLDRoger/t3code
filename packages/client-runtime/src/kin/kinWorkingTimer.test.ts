import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { recordServerClock } from "../clock.ts";
import { formatWorkingTimer } from "./kinWorkingTimer.ts";

const startedAt = "2026-12-02T10:00:00.000Z";
const startedAtMs = Date.parse(startedAt);

it.each([
  { name: "0 seconds", elapsedMs: 0, expected: "0s" },
  { name: "59 seconds", elapsedMs: 59_000, expected: "59s" },
  { name: "60 seconds", elapsedMs: 60_000, expected: "1m 0s" },
  { name: "61 seconds", elapsedMs: 61_000, expected: "1m 1s" },
  { name: "59 minutes 59 seconds", elapsedMs: 3_599_000, expected: "59m 59s" },
  { name: "1 hour", elapsedMs: 3_600_000, expected: "1h" },
  { name: "1 hour and 1 second", elapsedMs: 3_601_000, expected: "1h 1s" },
  { name: "24 hours", elapsedMs: 86_400_000, expected: "24h" },
  { name: "fractional seconds", elapsedMs: 59_900, expected: "59s" },
  { name: "a future start", elapsedMs: -1_000, expected: "0s" },
  { name: "an invalid start", start: "not a time", elapsedMs: 0, expected: "0s" },
  { name: "a device two minutes fast", elapsedMs: 185_000, offsetMs: -120_000, expected: "1m 5s" },
  { name: "a device five minutes fast", elapsedMs: 365_000, offsetMs: -300_000, expected: "1m 5s" },
  {
    name: "a future start after clock correction",
    elapsedMs: 60_000,
    offsetMs: -120_000,
    expected: "0s",
  },
])("formats $name", ({ name, start = startedAt, elapsedMs, offsetMs = 0, expected }) => {
  const environmentId = EnvironmentId.make(name);
  const sampledAtMs = startedAtMs + 180_000;
  recordServerClock(environmentId, {
    serverTimeMs: sampledAtMs + offsetMs,
    requestedAtMs: sampledAtMs,
    receivedAtMs: sampledAtMs,
  });

  expect(formatWorkingTimer(start, environmentId, startedAtMs + elapsedMs)).toBe(expected);
});
