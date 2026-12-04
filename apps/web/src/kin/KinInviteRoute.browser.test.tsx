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

const join = vi.hoisted(() => ({
  settle: (_outcome: string) => {},
  started: 0,
  phone: false,
  saved: true,
}));

vi.mock(import("../clientPersistenceStorage"), async (importOriginal) => ({
  ...(await importOriginal()),
  readBrowserClientSettings: () => (join.saved ? ({} as never) : null),
}));

vi.mock(import("@t3tools/shared/kinJoinLink"), async (importOriginal) => ({
  ...(await importOriginal()),
  inspectKinJoinLink: () => ({ _tag: "Link" }) as never,
  resolveKinInviteTarget: () => ({ credential: "invented-credential" }) as never,
}));

vi.mock(import("@t3tools/client-runtime/kin/kinJoin"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinJoinOffersApp: () => join.phone,
}));

vi.mock(import("./kinInviteAccept"), async (importOriginal) => ({
  ...(await importOriginal()),
  acceptKinInvite: () =>
    new Promise((resolve) => {
      join.started += 1;
      join.settle = resolve as never;
    }),
}));

function inviteRouter() {
  const rootRoute = createRootRoute({ component: Outlet });
  return createRouter({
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
}

function visitor(state: Partial<typeof join>) {
  Object.assign(join, { started: 0 }, state);
  return {
    [Symbol.dispose]() {
      Object.assign(join, { started: 0, phone: false, saved: true });
      vi.restoreAllMocks();
    },
  };
}

describe("the invite page", () => {
  it("says it is joining while the join is under way, then shows how it went", async () => {
    const router = inviteRouter();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(page.getByText("Joining your team…")).toBeVisible();

    join.settle("spent");
    await expect.element(page.getByText("This invite link no longer works")).toBeVisible();
    expect(page.getByText("Joining your team…").elements()).toHaveLength(0);
  });

  it("shows the waiting line when mounted the way the app starts, after the router's first load", async () => {
    const router = inviteRouter();
    // As main.tsx does: nothing is drawn until the first load settles.
    await router.load();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(page.getByText("Joining your team…")).toBeVisible();

    join.settle("spent");
    await expect.element(page.getByText("This invite link no longer works")).toBeVisible();
  });

  it("on a phone, says only one moment while it asks the host about the app, and joins nothing", async () => {
    using _phone = visitor({ phone: true });
    let answer = (_response: Response) => {};
    vi.spyOn(window, "fetch").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const router = inviteRouter();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(page.getByText("One moment.")).toBeVisible();
    expect(page.getByText("Joining your team…").elements()).toHaveLength(0);

    answer(Response.json({ appScheme: null }));
    await expect.element(page.getByText("Join your team")).toBeVisible();
    expect(join.started).toBe(0);
  });

  it("says it is joining in the browser's language to a visitor who never chose one", async () => {
    using _firstVisit = visitor({ saved: false });
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["de-DE"]);
    const router = inviteRouter();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(page.getByText("Du trittst deinem Team bei…")).toBeVisible();
    expect(page.getByText("Joining your team…").elements()).toHaveLength(0);
    join.settle("spent");
  });
});
