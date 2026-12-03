import { describe, expect, it } from "vite-plus/test";

import { cutLine, cutText, oneLine } from "./text.ts";

describe("cutText", () => {
  it.each([60, 80, 100, 112, 120, 160, 200, 240, 280, 300, 600, 4_000])(
    "uses a single ellipsis inside the %i-unit budget without trimming",
    (limit) => {
      const prefix = "x".repeat(limit - 2) + " ";
      expect(cutText(prefix + "x", limit)).toBe(prefix + "x");
      expect(cutText(prefix + "xy", limit)).toBe(prefix + "…");
    },
  );

  it.each([80, 120, 160, 200, 300, 2_000])(
    "trims the cut prefix but not untouched text at %i units",
    (limit) => {
      const prefix = "x".repeat(limit - 2);
      expect(cutText(prefix + "  ", limit, { trimEnd: true })).toBe(prefix + "  ");
      expect(cutText(prefix + " \nY", limit, { trimEnd: true })).toBe(prefix + "…");
    },
  );

  it.each([40, 60, 80, 280, 500])("cuts import fields at %i without a mark", (limit) => {
    const prefix = "x".repeat(limit - 1);
    expect(cutText(prefix + " xy", limit, { mark: "", trimEnd: true })).toBe(prefix);
  });

  it.each([80, 280, 600])("appends an ellipsis beyond the %i-unit prefix", (limit) => {
    const prefix = "x".repeat(limit);
    expect(cutText(prefix + "y", limit, { mark: () => "…" })).toBe(prefix + "…");
  });

  it.each([
    [600, (omitted: number) => `… (${omitted} more characters)`, "… (2 more characters)"],
    [4_000, (omitted: number) => `…[${omitted} more chars]`, "…[2 more chars]"],
  ] as const)("appends the original omission notice beyond %i units", (limit, mark, suffix) => {
    const prefix = "x".repeat(limit);
    expect(cutText(prefix, limit, { mark })).toBe(prefix);
    expect(cutText(prefix + "yz", limit, { mark })).toBe(prefix + suffix);
  });
});

describe("one-line previews", () => {
  it.each([
    [" \tfirst\r\nsecond\u00a0third  ", "first second third"],
    ["\u2028 \t", ""],
    ["first\u200bword", "first\u200bword"],
  ])("flattens %j", (text, expected) => {
    expect(oneLine(text)).toBe(expected);
  });

  it("flattens before cutting and keeps whitespace at the cut", () => {
    expect(cutLine("\tfirst \r\nsecond", 7)).toBe("first …");
  });
});
