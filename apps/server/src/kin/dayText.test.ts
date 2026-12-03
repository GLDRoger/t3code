import { describe, expect, it } from "vite-plus/test";

import { addDays, daysBetween, iso } from "./dayText.ts";

describe("dayText", () => {
  it("formats epoch milliseconds as ISO text", () => {
    expect(iso(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(iso(1764633600000)).toBe("2025-12-02T00:00:00.000Z");
  });

  it("counts signed days between plain dates", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("2026-12-31", "2026-12-01")).toBe(-30);
  });

  it("shifts plain dates across a month boundary", () => {
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});
