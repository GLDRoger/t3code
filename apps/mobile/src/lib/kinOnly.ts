// The Kin build's branding step rewrites this literal (branding/rules.yaml); app.config.ts reads it here.
const KIN_ONLY_BUILD: string = "kin-only:off";

/** Whether a build is Kin-only: the Kin build itself, or `devFlag` 1 (`EXPO_PUBLIC_KIN_ONLY`). */
export const isKinOnlyBuild = (devFlag: string | undefined) =>
  KIN_ONLY_BUILD === "kin-only:on" || devFlag === "1";

/**
 * A build that is Kin and nothing else: no coding threads, tabs or settings. Fixed when the app
 * is built, so it never changes under a running app. `EXPO_PUBLIC_KIN_ONLY=1` turns it on for dev.
 */
export const KIN_ONLY = isKinOnlyBuild(process.env.EXPO_PUBLIC_KIN_ONLY);

export const kinOnlyThemeIds = (ids: ReadonlyArray<string>) =>
  KIN_ONLY ? ids.filter((id) => id !== "t3-chat") : ids;
export const kinOnlyThemeOptions = <T extends { id: string; label: string }>(themes: T[]) =>
  KIN_ONLY
    ? themes
        .filter((theme) => theme.id !== "t3-chat")
        .map((theme) => ({ ...theme, label: theme.id === "t3-code" ? "Avalon Flow" : theme.label }))
    : themes;
