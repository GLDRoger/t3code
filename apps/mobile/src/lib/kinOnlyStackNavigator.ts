import { CommonActions, getStateFromPath } from "@react-navigation/native";
import { startDevAutoConnect, withoutPairingTarget } from "../features/connection/devAutoConnect";
import { restoreSettingsLinkState } from "../features/settings/settings-navigation";
import { createWorkspaceStackNavigator as createPlatformStackNavigator } from "../features/layout/createWorkspaceStackNavigator";
import { KIN_SCREENS } from "../features/chats/routes";
import { KIN_ONLY } from "./kinOnly";
import * as kinRoutes from "./kinOnlyRoutes";

const KIN_ONLY_ROUTES = KIN_ONLY ? kinRoutes.kinOnlyRouteNames(Object.keys(KIN_SCREENS)) : null;

export function kinOnlyStateFromPath(...args: Parameters<typeof getStateFromPath>) {
  if (KIN_ONLY_ROUTES === null) return undefined;
  const state = kinRoutes.kinOnlyLinkState(getStateFromPath(...args), KIN_ONLY_ROUTES);
  const settings = restoreSettingsLinkState(state, undefined);
  return startDevAutoConnect(withoutPairingTarget(settings));
}

export const kinOnlyActionFromState = (state: Parameters<typeof kinRoutes.isHomeLinkState>[0]) =>
  KIN_ONLY_ROUTES !== null && kinRoutes.isHomeLinkState(state)
    ? CommonActions.reset({ index: 0, routes: [{ name: "Home" }] })
    : undefined;

export const createWorkspaceStackNavigator: typeof createPlatformStackNavigator = (config) =>
  createPlatformStackNavigator(
    config?.screens === undefined
      ? config
      : { ...config, screens: kinRoutes.kinOnlyScreens(config.screens, KIN_ONLY_ROUTES) },
  );
