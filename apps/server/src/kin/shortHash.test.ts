// @effect-diagnostics-next-line nodeBuiltinImport:off -- compare the exact Node API that produced existing keys.
import * as NodeCrypto from "node:crypto";
import { expect, it } from "vite-plus/test";

import { sha256Hex, shortHash } from "./shortHash.ts";

it("preserves the truncated SHA-256 hex digest", () => {
  expect(shortHash("Tidewater Freight", 12)).toBe("ca255a935b5e");
  expect(shortHash("", 32)).toBe("e3b0c44298fc1c149afbf4c8996fb924");
});

it("preserves the inline SHA-256 hex digest for UTF-8 text and raw bytes", () => {
  for (const input of ["clé\0👩‍💻", Buffer.from([0, 0xff, 0xc3, 0xa9, 0x80])]) {
    expect(sha256Hex(input)).toBe(NodeCrypto.createHash("sha256").update(input).digest("hex"));
  }
});
