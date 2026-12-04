import { KIN_ONLY } from "./kinOnly";

const allowsTheme = (id: string) => !KIN_ONLY || id !== "t3-chat";

/** The theme ids a saved preference may name: the Kin-only build has no T3 Chat theme. */
export const kinOnlyThemeIds = (ids: ReadonlyArray<string>): ReadonlyArray<string> =>
  KIN_ONLY ? ids.filter(allowsTheme) : ids;

/** The theme picker's options: the Kin-only build names the default theme Avalon Flow and drops T3 Chat. */
export const kinOnlyThemeOptions = <Option extends { readonly id: string; readonly label: string }>(
  options: ReadonlyArray<Option>,
): ReadonlyArray<Option> =>
  KIN_ONLY
    ? options
        .filter((option) => allowsTheme(option.id))
        .map((option) => (option.id === "t3-code" ? { ...option, label: "Avalon Flow" } : option))
    : options;
