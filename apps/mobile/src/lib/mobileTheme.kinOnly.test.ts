import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_OPTIONS,
  resolveMobileThemeIds,
} from "./mobileTheme";

const devFlag = vi.hoisted(() => {
  const before = process.env.EXPO_PUBLIC_KIN_ONLY;
  process.env.EXPO_PUBLIC_KIN_ONLY = "1";
  return before;
});
afterAll(() => {
  if (devFlag === undefined) delete process.env.EXPO_PUBLIC_KIN_ONLY;
  else process.env.EXPO_PUBLIC_KIN_ONLY = devFlag;
});

describe("themes in the Kin-only build", () => {
  it("names the default theme Avalon Flow and offers every other theme but T3 Chat", () => {
    expect(MOBILE_THEME_OPTIONS).toEqual([
      { id: DEFAULT_MOBILE_THEME_ID, label: "Avalon Flow" },
      { id: "material-you", label: "Material You" },
      ...BUILT_IN_THEMES.filter((theme) => theme.id !== "t3-chat").map((theme) => ({
        id: theme.id,
        label: theme.label,
      })),
    ]);
  });

  it("opens a saved T3 Chat theme as the default theme and keeps the others", () => {
    expect(resolveMobileThemeIds({ lightThemeId: "t3-chat", darkThemeId: "grove" })).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: "grove",
    });
    expect(resolveMobileThemeIds({ themeId: "t3-chat" })).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: DEFAULT_MOBILE_THEME_ID,
    });
  });
});
