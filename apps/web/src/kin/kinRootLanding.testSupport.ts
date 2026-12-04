import { isRedirect } from "@tanstack/react-router";

import type { Route } from "../routes/__root";

/** Addresses the root route decides: coding threads, settings, Avalon Flow's own, sign-in, unknown. */
const ROOT_ADDRESSES = [
  "/",
  "/env-1/thread-1",
  "/threads/env-1/thread-1",
  "/settings/general",
  "/settings/worktrees",
  "/kin",
  "/kin/invite",
  "/guest",
  "/pair",
  "/no/such/page",
];

type BeforeLoad = (input: {
  readonly location: { readonly pathname: string };
}) => Promise<{ readonly authGateState: { readonly status: string; readonly chatOnly?: true } }>;

/** Where the root route's own decision sends an address: a redirect's target, or the gate it opens. */
async function landing(route: typeof Route, pathname: string): Promise<string> {
  try {
    const { authGateState } = await (route.options.beforeLoad as BeforeLoad)({
      location: { pathname },
    });
    return `stays (${authGateState.status}${authGateState.chatOnly ? ", chat only" : ""})`;
  } catch (error) {
    if (!isRedirect(error)) throw error;
    const { to, search, state } = error.options;
    const query =
      typeof search === "object"
        ? new URLSearchParams(search as Record<string, string>).toString()
        : "";
    const thread = typeof state === "object" ? state.kinStrayThread : undefined;
    const stray = thread ? ` naming ${thread.threadId}` : "";
    return `→ ${String(to)}${query ? `?${query}` : ""}${stray}`;
  }
}

export async function rootLandings(route: typeof Route): Promise<Record<string, string>> {
  const rows: Record<string, string> = {};
  for (const address of ROOT_ADDRESSES) rows[address] = await landing(route, address);
  return rows;
}
