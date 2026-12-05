import { Outlet, redirect } from "@tanstack/react-router";

import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette } from "../components/CommandPalette";
import type { resolveInitialServerAuthGateState } from "../environments/primary";
import { kinListAt } from "./kinListSwitch";
import { isKinTeammateGate } from "./kinTeammateGate";
import { rememberKinTeammate } from "./kinTeammateMark";

export { isKinTeammateGate };

type AuthGateState = Awaited<ReturnType<typeof resolveInitialServerAuthGateState>>;

/** Marks a teammate's browser and lands its session on Kin's list, any settings page over it. */
export function routeKinSession(authGateState: AuthGateState, pathname: string) {
  if (authGateState.status === "authenticated")
    rememberKinTeammate(isKinTeammateGate(authGateState));
  if (isKinTeammateGate(authGateState) && kinListAt(pathname) !== "kin") {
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
