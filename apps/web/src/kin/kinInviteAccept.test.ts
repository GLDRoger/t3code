import { describe, expect, it, vi } from "vite-plus/test";

import { acceptKinInvite, kinInviteMayRetry, kinInviteOutcome } from "./kinInviteAccept";

describe("kinInviteOutcome", () => {
  it.each([
    [204, "joined", false],
    [400, "spent", false],
    [409, "limit", false],
    // The host never read the link: wrong origin, wrong body, or an older host without the route.
    [403, "failed", true],
    [404, "failed", true],
    [415, "failed", true],
    [429, "failed", true],
    // A proxy may answer these after the host spent the link, so they promise nothing about it.
    [500, "unreachable", true],
    [502, "unreachable", true],
    [503, "unreachable", true],
    [504, "unreachable", true],
    [null, "unreachable", true],
    // An unfollowed redirect reads as an opaque answer with status 0.
    [0, "failed", true],
  ] as const)("reads %s as %s, offering Try again: %s", (status, outcome, retry) => {
    expect(kinInviteOutcome(status)).toBe(outcome);
    expect(kinInviteMayRetry(outcome)).toBe(retry);
  });
});

describe("acceptKinInvite", () => {
  it("asks the host once per link, and again only for a new link or Try again after no definite answer", async () => {
    const statuses = [400, 204, 502, 400];
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: statuses.shift() ?? 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const asked = () =>
        fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).secret);
      expect(await acceptKinInvite("first")).toBe("spent");
      expect(await acceptKinInvite("first")).toBe("spent");
      expect(await acceptKinInvite("second")).toBe("joined");
      expect(await acceptKinInvite("third")).toBe("unreachable");
      // The router runs the page's load twice on open; the second run reuses the failure.
      expect(await acceptKinInvite("third")).toBe("unreachable");
      expect(await acceptKinInvite("third", { again: true })).toBe("spent");
      expect(await acceptKinInvite("third", { again: true })).toBe("spent");
      expect(asked()).toEqual(["first", "second", "third", "third"]);
      expect(fetchMock.mock.calls.map(([, init]) => init?.redirect)).toEqual(
        Array(4).fill("manual"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
