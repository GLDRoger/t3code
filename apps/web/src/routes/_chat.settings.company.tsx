import { createFileRoute } from "@tanstack/react-router";

import { KinSettingsMoved } from "../kin/KinSettingsView";

function SettingsCompanyRoute() {
  return <KinSettingsMoved page="company" />;
}

export const Route = createFileRoute("/_chat/settings/company")({
  component: SettingsCompanyRoute,
});
