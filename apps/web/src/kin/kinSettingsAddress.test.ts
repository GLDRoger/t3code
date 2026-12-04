import type { KinHost } from "@t3tools/client-runtime/kin/kinHost";
import { EnvironmentId, KinOrgId, KinPersonId } from "@t3tools/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import {
  closeKinSettings,
  kinMovedSettingsSearch,
  openKinSettingsInstead,
} from "./kinSettingsAddress";

describe("openKinSettingsInstead", () => {
  it("opens Kin's Settings on a section in place of the agent page, and Back brings the page back", () => {
    const history = createMemoryHistory({
      initialEntries: ["/kin/env/org/chat-1?agent=finance&tab=x"],
    });
    openKinSettingsInstead(history, "check-ins", "agent");
    expect(`${history.location.pathname}${history.location.search}`).toBe(
      "/kin/env/org/chat-1?tab=x&settings=check-ins",
    );
    closeKinSettings(history);
    expect(history.location.search).toBe("?agent=finance&tab=x");
  });
});

const answeredHost = {
  _tag: "host",
  environmentId: EnvironmentId.make("env-1"),
  probe: {
    _tag: "ready",
    orgs: {
      orgs: [],
      me: [{ orgId: KinOrgId.make("org-1"), personId: KinPersonId.make("owner") }],
    },
  },
} as const;

describe("kinMovedSettingsSearch", () => {
  it.each([
    ["connected", { ...answeredHost, connected: true }, { settings: "agents", at: "kin-stop" }],
    [
      "offline with a last answer",
      { ...answeredHost, connected: false },
      { settings: "agents", at: "kin-stop" },
    ],
    ["never answered", { ...answeredHost, connected: true, probe: { _tag: "pending" } }, null],
  ] satisfies ReadonlyArray<readonly [string, KinHost, unknown]>)(
    "chooses the Settings destination when the host is %s",
    (_state, host, expected) => {
      expect(kinMovedSettingsSearch(host, "company", "kin-stop")).toEqual(expected);
    },
  );
});
