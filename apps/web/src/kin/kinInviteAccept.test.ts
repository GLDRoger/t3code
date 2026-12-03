import { describe, expect, it, vi } from "vite-plus/test";

import { acceptKinInvite, kinInviteOutcome } from "./kinInviteAccept";

describe("kinInviteOutcome", () => {
  it.each([
    [204, "joined"],
    [400, "spent"],
    [409, "limit"],
    // The host never read the link: wrong origin, wrong body, or an older host without the route.
    [403, "failed"],
    [404, "failed"],
    [415, "failed"],
    [429, "failed"],
    // A proxy may answer these after the host spent the link, so they promise nothing about it.
    [500, "unreachable"],
    [502, "unreachable"],
    [503, "unreachable"],
    [504, "unreachable"],
    [null, "unreachable"],
  ] as const)("reads %s as %s", (status, outcome) => {
    expect(kinInviteOutcome(status)).toBe(outcome);
  });
});

describe("acceptKinInvite", () => {
  it("asks the host once per link, and again for a new link or after no definite answer", async () => {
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
      expect(await acceptKinInvite("third")).toBe("spent");
      expect(await acceptKinInvite("third")).toBe("spent");
      expect(asked()).toEqual(["first", "second", "third", "third"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
