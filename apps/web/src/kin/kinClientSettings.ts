import { kinDefaultNotificationMode } from "@t3tools/client-runtime/kin/kinMessageAlerts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { isInKinDesktopWindow } from "./kinDesktopWindow";
import { KIN_WEB_ONLY } from "./kinWebOnly";

const KIN_CLIENT_DEFAULTS = {
  ...DEFAULT_CLIENT_SETTINGS,
  notificationMode: kinDefaultNotificationMode({ kinWebOnly: true, inKinDesktopWindow: false }),
};
const KIN_UNIFIED_DEFAULTS = { ...DEFAULT_UNIFIED_SETTINGS, ...KIN_CLIENT_DEFAULTS };

export function kinDefaultClientSettings(
  context: Parameters<typeof kinDefaultNotificationMode>[0] = {
    kinWebOnly: KIN_WEB_ONLY,
    inKinDesktopWindow: isInKinDesktopWindow(),
  },
) {
  return kinDefaultNotificationMode(context) === DEFAULT_CLIENT_SETTINGS.notificationMode
    ? DEFAULT_CLIENT_SETTINGS
    : KIN_CLIENT_DEFAULTS;
}

export function kinDefaultUnifiedSettings(
  context?: Parameters<typeof kinDefaultClientSettings>[0],
) {
  return kinDefaultClientSettings(context) === DEFAULT_CLIENT_SETTINGS
    ? DEFAULT_UNIFIED_SETTINGS
    : KIN_UNIFIED_DEFAULTS;
}
