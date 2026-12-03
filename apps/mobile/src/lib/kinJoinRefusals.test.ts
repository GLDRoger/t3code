import { AppState } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { kinJoinRefusalAlerts } from "./kinJoinRefusals";

vi.mock("react-native", () => ({ AppState: { addEventListener: vi.fn() } }));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./rootNavigation", () => ({ whenRootNavigationReady: vi.fn() }));

const BAD = "t3code://kin/join?link=https%3A%2F%2Fteam.example%2Fpair%23s1";
const OTHER = "t3code://kin/join?link=http%3A%2F%2Fteam.example%2Fkin%2Finvite%23s1";

describe("kinJoinRefusalAlerts", () => {
  it("alerts once per delivered link: the launch link's one replay is not a new open", () => {
    const alert = vi.fn();
    const refusals = kinJoinRefusalAlerts(alert);
    const appState = vi.mocked(AppState.addEventListener).mock.calls.at(-1)![1];

    expect(refusals.launched(BAD)).toBe(BAD);
    refusals.refused(BAD, "NotALink");
    refusals.refused(BAD, "NotALink");
    expect(alert).toHaveBeenCalledTimes(1);

    // Opened again while the app stays open, then again after leaving and coming back.
    refusals.refused(BAD, "NotALink");
    refusals.refused(OTHER, "Insecure");
    expect(alert).toHaveBeenCalledTimes(3);

    refusals.launched(BAD);
    refusals.refused(BAD, "NotALink");
    appState("background");
    refusals.refused(BAD, "NotALink");
    expect(alert.mock.calls).toEqual([
      ["NotALink"],
      ["NotALink"],
      ["Insecure"],
      ["NotALink"],
      ["NotALink"],
    ]);
  });
});
