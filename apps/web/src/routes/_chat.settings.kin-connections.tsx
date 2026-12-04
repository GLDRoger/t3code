import { createFileRoute } from "@tanstack/react-router";

import { KinSettingsMoved } from "../kin/KinSettingsView";

function SettingsKinConnectionsRoute() {
  return <KinSettingsMoved page="connections" fallback={null} />;
}

export const Route = createFileRoute("/_chat/settings/kin-connections")({
  component: SettingsKinConnectionsRoute,
});
