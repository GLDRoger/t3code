import { describe, expect, it } from "vite-plus/test";

import { m } from "../i18n/messages";
import {
  formatRelativeElapsed,
  msUntilRelativeTimeChange,
  relativeTimeElapsedMs,
} from "../timestampFormat";
import { kinChatRowWords } from "./kinChatRowTime";

// Off the minute, so a clock floored to the minute reads a step behind.
const sentAt = "2026-10-19T12:00:30.000Z";
const sentMs = Date.parse(sentAt);

// What the row renders: T3's `useRelativeTimeState` snapshot at the exact instant.
const rowWords = (nowMs: number) =>
  kinChatRowWords(formatRelativeElapsed(relativeTimeElapsedMs(sentAt, nowMs) ?? 0, m), m);

describe("web chat row time", () => {
  // The phone row's words for the same instants (apps/mobile/src/lib/time.test.ts), "<1m" read as "now".
  it.each([
    [59_999, "now", "1m"],
    [3_599_999, "59m", "1h"],
    [86_399_999, "23h", "1d"],
    [120 * 86_400_000 - 1, "119d", "120d"],
  ] as const)(
    "says the phone's words either side of %i ms and changes on that ms",
    (elapsed, before, after) => {
      const nowMs = sentMs + elapsed;
      expect(rowWords(nowMs)).toBe(before);
      expect(msUntilRelativeTimeChange(sentAt, nowMs)).toBe(1);
      expect(rowWords(nowMs + 1)).toBe(after);
    },
  );
});
