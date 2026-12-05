import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { ServerSettings } from "./settings.ts";

const decode = Schema.decodeUnknownSync(ServerSettings);

it("defaults the first reader off for older host settings", () => {
  expect(decode({})).toMatchObject({
    kinFirstReader: false,
    kinFirstReaderInstructsAt: 0.3,
  });
});

it("round-trips the host's first-reader switch and bounded threshold", () => {
  const encode = Schema.encodeSync(ServerSettings);
  const settings = { kinFirstReader: true, kinFirstReaderInstructsAt: 0.5 };
  expect(decode(encode(decode(settings)))).toMatchObject(settings);
  for (const invalid of [-0.1, 1.1, Infinity, NaN]) {
    expect(() => decode({ kinFirstReaderInstructsAt: invalid })).toThrow();
  }
});
