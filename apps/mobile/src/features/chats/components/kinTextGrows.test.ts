import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ useWindowDimensions: () => ({ fontScale: 1 }) }));

import { kinWholeWords } from "./kinTextGrows";

describe("kinWholeWords", () => {
  it("gives each word its own line and lets it shrink once text grows", () => {
    expect(kinWholeWords("  Tidewater   Freight invoices ", true)).toEqual({
      numberOfLines: 3,
      adjustsFontSizeToFit: true,
    });
    expect(kinWholeWords("", true)).toEqual({ numberOfLines: 1, adjustsFontSizeToFit: true });
  });

  it("leaves the text alone at the default size", () => {
    expect(kinWholeWords("Tidewater Freight", false)).toEqual({});
  });
});
