import { describe, expect, it, vi } from "vite-plus/test";

const session = vi.hoisted(() => ({
  current: { status: "authenticated" } as { status: "authenticated"; chatOnly?: true },
}));
vi.mock(import("./kinWebOnly"), async (importOriginal) => ({
  ...(await importOriginal()),
  KIN_WEB_ONLY: true,
}));
vi.mock(import("../environments/primary"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveInitialServerAuthGateState: async () => session.current,
}));

import { Route } from "../routes/__root";
import { rootLandings } from "./kinRootLanding.testSupport";

describe("the root route in the Avalon Flow web app", () => {
  it("lands the owner's session on the same page for each address", async () => {
    session.current = { status: "authenticated" };
    expect(await rootLandings(Route)).toEqual({
      "/": "→ /kin",
      "/env-1/thread-1": "→ /kin naming thread-1",
      "/threads/env-1/thread-1": "→ /kin naming thread-1",
      "/settings/general": "stays (authenticated)",
      "/settings/worktrees": "→ /kin?settings=",
      "/kin": "stays (authenticated)",
      "/kin/invite": "stays (guest)",
      "/guest": "stays (guest)",
      "/pair": "stays (authenticated)",
      "/no/such/page": "→ /kin",
    });
  });

  it("lands a teammate's chat-only session on the same page for each address", async () => {
    session.current = { status: "authenticated", chatOnly: true };
    expect(await rootLandings(Route)).toEqual({
      "/": "→ /kin",
      "/env-1/thread-1": "→ /kin naming thread-1",
      "/threads/env-1/thread-1": "→ /kin naming thread-1",
      "/settings/general": "→ /kin?settings=general",
      "/settings/worktrees": "→ /kin?settings=",
      "/kin": "stays (authenticated, chat only)",
      "/kin/invite": "stays (guest)",
      "/guest": "stays (guest)",
      "/pair": "→ /kin",
      "/no/such/page": "→ /kin",
    });
  });
});
