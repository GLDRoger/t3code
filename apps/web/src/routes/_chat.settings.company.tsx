import { createFileRoute } from "@tanstack/react-router";

import { KinSettingsMoved } from "../kin/KinSettingsView";

function SettingsCompanyRoute() {
  return <KinSettingsMoved page="company" fallback={null} />;
}

export const Route = createFileRoute("/_chat/settings/company")({
  component: SettingsCompanyRoute,
});
