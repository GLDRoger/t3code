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
