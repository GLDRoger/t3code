import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../test/render";
import { Route } from "../routes/kin.invite";

const join = vi.hoisted(() => ({ settle: (_outcome: string) => {} }));

vi.mock(import("@t3tools/shared/kinJoinLink"), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectKinJoinLink: () => ({ _tag: "Link" }) as never,
  resolveKinInviteTarget: () => ({ credential: "invented-credential" }) as never,
}));

vi.mock(import("@t3tools/client-runtime/kin/kinJoin"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinJoinOffersApp: () => false,
}));

vi.mock(import("./kinInviteAccept"), async (importOriginal) => ({
  ...(await importOriginal()),
  acceptKinInvite: () =>
    new Promise((resolve) => {
      join.settle = resolve as never;
    }),
}));

describe("the invite page", () => {
  it("says it is joining while the join is under way, then shows how it went", async () => {
    const rootRoute = createRootRoute({ component: Outlet });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        // As the generated route tree places it; its options type knows only the app's tree.
        Route.update({
          id: "/kin/invite",
          path: "/kin/invite",
          getParentRoute: () => rootRoute,
        } as never),
      ]),
      history: createMemoryHistory({ initialEntries: ["/kin/invite"] }),
    });
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(page.getByText("Joining your team…")).toBeVisible();

    join.settle("spent");
    await expect.element(page.getByText("This invite link no longer works")).toBeVisible();
    expect(page.getByText("Joining your team…").elements()).toHaveLength(0);
  });
});
