import type { KinCompanySettingsKey, KinWarningPercent } from "@t3tools/contracts";

const choices = [
  { value: "off", label: "Off" },
  { value: 50, label: "50%" },
  { value: 60, label: "60%" },
  { value: 70, label: "70%" },
  { value: 80, label: "80%" },
  { value: 90, label: "90%" },
  { value: 95, label: "95%" },
] as const satisfies ReadonlyArray<{ value: KinWarningPercent; label: string }>;

export const KIN_COMPANY_SETTINGS_ROWS = {
  planWarnAtPercent: {
    label: "AI plan warning",
    choices,
    description: "Get a message when your AI plan reaches this percentage.",
  },
  dailyLimitWarnAtPercent: {
    label: "Daily limit warning",
    choices,
    description: "Get a message when your agents use this percentage of today’s limit.",
  },
} as const satisfies Partial<
  Record<KinCompanySettingsKey, { label: string; choices: typeof choices; description: string }>
>;
