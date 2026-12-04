import { Outlet, redirect } from "@tanstack/react-router";

import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette } from "../components/CommandPalette";
import { enterKinSession, isChatOnlySession } from "./kinChatOnlySession";
import { kinListAt } from "./kinListSwitch";
import { rememberKinTeammate } from "./kinTeammateMark";

type AuthGateState = { readonly status: string };

/** The root gate let a teammate's session in. */
export function kinChatOnlyGate(authGateState: AuthGateState) {
  return authGateState.status === "authenticated" && isChatOnlySession();
}

/** Marks a teammate's browser and lands its session on Kin's list, any settings page over it. */
export function routeKinSession(authGateState: AuthGateState, pathname: string) {
  if (authGateState.status !== "authenticated") return;
  enterKinSession();
  rememberKinTeammate(isChatOnlySession());
  if (isChatOnlySession() && kinListAt(pathname) !== "kin") {
    throw redirect({
      to: "/kin",
      search: pathname.startsWith("/settings")
        ? { settings: pathname.split("/")[2] || "general" }
        : {},
      replace: true,
    });
  }
}

/** A teammate's session gets Kin's list and chats: no setup, thread sync or coding chrome. */
export function KinChatOnlyRoot() {
  return (
    <CommandPalette>
      <AppSidebarLayout chatOnly>
        <Outlet />
      </AppSidebarLayout>
    </CommandPalette>
  );
}
