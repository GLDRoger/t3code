import { acp, antigravity } from "./providers/acp.ts";
import { claude } from "./providers/claude.ts";
import { codex } from "./providers/codex.ts";
import type { KinProvider } from "./providers/provider.ts";

/** Every provider a Kin agent runs on; each passes `conformance.test.ts`. */
export const KIN_PROVIDERS = [claude, codex, acp, antigravity] as const;

export const kinProviderOf = (
  driver: string | undefined,
):
  | (Pick<KinProvider<never>, "instructionPlacement" | "promptCache"> & {
      readonly backgroundRun?: object;
    })
  | undefined => KIN_PROVIDERS.find((provider) => provider.driver === driver);
