/** Fixed spans in milliseconds. A day here is always 24 hours, never a calendar day. */
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;

export const cappedBackoffMs = (baseMs: number, exponent: number, capMs: number) =>
  Math.min(capMs, baseMs * 2 ** exponent);

export const triggerBackoffMs = (failures: number) =>
  cappedBackoffMs(MINUTE_MS, failures - 1, 15 * MINUTE_MS);
