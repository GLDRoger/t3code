import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { AuthKinChatScope, EnvironmentAuthorizationError } from "./auth.ts";
import { KinChatError, KinOrgId } from "./kinChat.ts";

const warning = {
  type: "percent_or_off",
  default: 80,
  floor: 50,
  ceiling: 95,
  whoMayChange: "owner_level",
  agentMayPropose: "percent_only",
} as const;

const warnings = {
  planWarnAtPercent: warning,
  dailyLimitWarnAtPercent: warning,
} as const;

const scheduledRunCap = {
  type: "integer",
  floor: 1,
  ceiling: 120,
  whoMayChange: "owner_level",
  agentMayPropose: "lower_only",
} as const;

const scheduledRunCaps = {
  scheduledRunMemberDailyCap: { ...scheduledRunCap, default: 20 },
  scheduledRunOwnerDailyCap: { ...scheduledRunCap, default: 60 },
} as const;

export const KIN_COMPANY_SETTINGS = { ...warnings, ...scheduledRunCaps } as const;

const KinWarningPercent = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: warning.floor, maximum: warning.ceiling })),
  Schema.Literal("off"),
]);
export type KinWarningPercent = typeof KinWarningPercent.Type;

const withDefault = ({ default: value }: typeof warning) =>
  KinWarningPercent.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));

const KinScheduledRunCap = Schema.Int.check(
  Schema.isBetween({ minimum: scheduledRunCap.floor, maximum: scheduledRunCap.ceiling }),
);

export const KinCompanySettingsValues = Schema.Struct({
  ...Record.map(warnings, withDefault),
  // The cap reader supplies defaults. Unset caps stay absent in existing warning documents.
  ...Record.map(scheduledRunCaps, () => Schema.optionalKey(KinScheduledRunCap)),
});
export type KinCompanySettingsKey = keyof typeof KIN_COMPANY_SETTINGS;
export const KIN_COMPANY_SETTINGS_DEFAULTS = Record.map(
  warnings,
  (setting) => setting.default,
) satisfies typeof KinCompanySettingsValues.Type;

const KinCompanySettingsRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const KinCompanySettingsGetInput = Schema.Struct({ orgId: KinOrgId });
export type KinCompanySettingsGetInput = typeof KinCompanySettingsGetInput.Type;
const revisionedOrg = { orgId: KinOrgId, rev: KinCompanySettingsRevision };
const KinCompanySettingsSetInput = Schema.Union([
  Schema.Struct({
    ...revisionedOrg,
    key: Schema.Literals(Record.keys(warnings)),
    value: KinWarningPercent,
  }),
  Schema.Struct({
    ...revisionedOrg,
    key: Schema.Literals(Record.keys(scheduledRunCaps)),
    value: KinScheduledRunCap,
  }),
]);
export type KinCompanySettingsSetInput = typeof KinCompanySettingsSetInput.Type;

const KinCompanySettingsRead = Schema.Struct({
  orgId: KinOrgId,
  rev: KinCompanySettingsRevision,
  values: KinCompanySettingsValues,
});
export type KinCompanySettingsRead = typeof KinCompanySettingsRead.Type;

const KinError = Schema.Union([KinChatError, EnvironmentAuthorizationError]);
export const KinCompanySettingsRpcs = [
  Rpc.make("kin.companySettings.get", {
    payload: KinCompanySettingsGetInput,
    success: KinCompanySettingsRead,
    error: KinError,
  }),
  Rpc.make("kin.companySettings.set", {
    payload: KinCompanySettingsSetInput,
    success: KinCompanySettingsRead,
    error: KinError,
  }),
] as const;

export const KIN_COMPANY_SETTINGS_RPC_SCOPES = {
  "kin.companySettings.get": AuthKinChatScope,
  "kin.companySettings.set": AuthKinChatScope,
} as const;

export const KIN_COMPANY_SETTINGS_RPC_ACCESS = {
  "kin.companySettings.get": warning.whoMayChange,
  "kin.companySettings.set": warning.whoMayChange,
} as const;
