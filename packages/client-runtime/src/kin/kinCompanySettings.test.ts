import { KIN_COMPANY_SETTINGS, KinCompanySettingsValues } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { KIN_COMPANY_SETTINGS_ROWS } from "./kinCompanySettings.ts";

it("offers the short list of valid warning choices on both settings rows", () => {
  const decode = Schema.decodeUnknownSync(KinCompanySettingsValues);
  for (const key of ["planWarnAtPercent", "dailyLimitWarnAtPercent"] as const) {
    const values = KIN_COMPANY_SETTINGS_ROWS[key].choices.map(({ value }) => value);
    expect(values).toEqual(["off", 50, 60, 70, 80, 90, 95]);
    expect(values).toContain(KIN_COMPANY_SETTINGS[key].default);
    for (const value of values) expect(decode({ [key]: value })[key]).toBe(value);
  }
});
