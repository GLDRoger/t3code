import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { AuthKinChatScope } from "./auth.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "./clientRpcPermissions.ts";
import { KinCompanySettingsRpcs, KinCompanySettingsValues } from "./kinCompanySettings.ts";
import { kinRpcAccess } from "./kinRpcs.ts";

it("fills omitted warning settings and exposes only this build's keys", () => {
  const decode = Schema.decodeUnknownSync(KinCompanySettingsValues);
  expect(decode({})).toEqual({ planWarnAtPercent: 80, dailyLimitWarnAtPercent: 80 });
  expect(decode({ planWarnAtPercent: 51, dailyLimitWarnAtPercent: "off", future: true })).toEqual({
    planWarnAtPercent: 51,
    dailyLimitWarnAtPercent: "off",
  });
});

it("declares both settings calls owner level with the Kin Chat scope", () => {
  for (const { _tag } of KinCompanySettingsRpcs) {
    expect(CLIENT_GUARDED_RPC_SCOPES[_tag]).toBe(AuthKinChatScope);
    expect(kinRpcAccess(_tag)).toBe("owner_level");
  }
});
