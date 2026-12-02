import { expect, it } from "vite-plus/test";

import { shortHash } from "./shortHash.ts";

it("preserves the truncated SHA-256 hex digest", () => {
  expect(shortHash("Tidewater Freight", 12)).toBe("ca255a935b5e");
  expect(shortHash("", 32)).toBe("e3b0c44298fc1c149afbf4c8996fb924");
});
