import { installKinNotifications } from "./notifications/installKinNotifications";
import { installKinNotificationSync } from "./notifications/kinNotificationSync";
import { CommonActions } from "@react-navigation/native";

import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { installKinAccessEnded, installKinChatOnlyMemory } from "./state/kinChatOnly";
import { clearAppShortcuts } from "../shortcuts/appShortcutsRuntime";
import { startKinSharedFileInbox } from "./kinSharedFileInbox";
import * as kinHome from "./state/kinHome";
import { startKinOutbox } from "./state/kinOutboxDelivery";
import { startKinWaiting } from "./state/kinWaitingWatcher";

export const phoneHome = {
  installShareInbox: (coding: () => () => void) =>
    kinHome.installForKinHome({ kin: startKinSharedFileInbox, coding }),
  installShortcuts: (coding: () => () => void) =>
    kinHome.installForKinHome({ kin: clearAppShortcuts, coding }),
  presentPendingShare: (present: () => void) => {
    if (!kinHome.readKinIsHome()) present();
  },
  restoreLaunchURL: kinHome.restoreCodingLaunchURL,
};

const resetToHome = () =>
  whenRootNavigationReady(() =>
    rootNavigationRef.dispatch(CommonActions.reset({ index: 0, routes: [{ name: "Home" }] })),
  );

/**
 * Kin's app services. Install before upstream's notification router: Kin reads the cold-start
 * notification response before that router consumes it.
 */
export function installKin(navigate: (href: string) => void): () => void {
  const disposers = [
    startKinOutbox(),
    startKinWaiting(),
    installKinNotifications(navigate),
    installKinNotificationSync(),
    installKinChatOnlyMemory(),
    kinHome.installKinShellReset(resetToHome),
    installKinAccessEnded(() => {
      // Where Kin is home, Home may be showing the team that ended.
      if (kinHome.readKinIsHome()) resetToHome();
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
