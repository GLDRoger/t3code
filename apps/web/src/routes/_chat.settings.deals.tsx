import { createFileRoute } from "@tanstack/react-router";

import { KinSettingsMoved } from "../kin/KinSettingsView";

function SettingsDealsRoute() {
  return <KinSettingsMoved page="deals" fallback={null} />;
}

export const Route = createFileRoute("/_chat/settings/deals")({
  component: SettingsDealsRoute,
});
