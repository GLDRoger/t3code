import { describe, expect, it } from "vite-plus/test";

import { kinSystemWeekStartsOn } from "./kinPhoneWeekStart";

describe("kinSystemWeekStartsOn", () => {
  it.each([
    [
      "iOS First Day of Week Monday wins over a Sunday region",
      { firstWeekday: { gregorian: 2 }, locale: "en_US" },
      1,
    ],
    ["iOS First Day of Week Sunday", { firstWeekday: { gregorian: 1 }, locale: "en_GB" }, 0],
    ["iOS First Day of Week Saturday", { firstWeekday: { gregorian: 7 }, locale: "en_GB" }, 6],
    ["iOS region United Kingdom, language English (UK)", { locale: "en_GB" }, 1],
    [
      "iOS region United Kingdom with the language left English (US)",
      { locale: "en_US@rg=gbzzzz" },
      1,
    ],
    ["iOS region United States under a British language", { locale: "en_GB@rg=uszzzz" }, 0],
    ["Android region keyword", { locale: "en-US-u-rg-gbzzzz" }, 1],
    ["iOS region United States", { locale: "en_US" }, 0],
    ["iOS locale carrying its first-weekday keyword", { locale: "en_US@fw=mon" }, 1],
    ["Android region with its First day of week choice", { locale: "en-US-u-fw-mon" }, 1],
    ["Android region alone", { locale: "en-GB" }, 1],
    [
      "an out-of-range system value falls back to the region",
      { firstWeekday: { gregorian: 9 }, locale: "en_US" },
      0,
    ],
    ["nothing readable falls back to Monday", { firstWeekday: "x", locale: 3 }, 1],
  ])("%s", (_name, system, expected) => {
    expect(kinSystemWeekStartsOn(system)).toBe(expected);
  });
});
