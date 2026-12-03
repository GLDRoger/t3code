import { describe, expect, it } from "vite-plus/test";

import { fitBillPhotoSize } from "./kinBillPhotoSize.ts";

describe("fitBillPhotoSize", () => {
  it.each([
    [{ width: 4032, height: 3024 }, 3_000_000, null],
    [{ width: 10000, height: 5000 }, 3_000_000, null],
    [{ width: 12000, height: 6000 }, 3_000_000, { width: 10000, height: 5000 }],
    [{ width: 6000, height: 12000 }, 3_000_000, { width: 5000, height: 10000 }],
    [{ width: 10000, height: 5000 }, 41_943_040, { width: 4500, height: 2250 }],
    [{ width: 10000, height: 5001 }, 10_485_760, { width: 9999, height: 5000 }],
  ] as const)("fits %j and %i bytes within the upload ceilings", (size, bytes, expected) => {
    expect(fitBillPhotoSize(size, bytes)).toEqual(expected);
  });
});
