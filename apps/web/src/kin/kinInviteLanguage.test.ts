import { describe, expect, it } from "vite-plus/test";

import { kinInviteLocale } from "./kinInviteLanguage";

describe("kinInviteLocale", () => {
  it.each([
    // Never chose a language here: the page follows the browser.
    [false, ["de-DE", "en"], "de"],
    [false, ["fr-CA"], "fr"],
    [false, ["pt-BR"], "pt-BR"],
    [false, ["xx-YY", "sv-SE"], "sv"],
    // English, or nothing supported, is what the app shows anyway.
    [false, ["en-GB", "de"], null],
    [false, ["xx-YY"], null],
    [false, [], null],
    // Saved settings hold the person's language, even when it is the default.
    [true, ["de-DE"], null],
  ] as const)("saved %s, browser %j: %s", (saved, browser, locale) => {
    expect(kinInviteLocale(saved, browser)).toBe(locale);
  });
});
