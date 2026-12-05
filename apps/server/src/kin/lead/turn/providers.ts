import { acp, antigravity } from "./providers/acp.ts";
import { claude } from "./providers/claude.ts";
import { codex } from "./providers/codex.ts";
import type { KinProvider } from "./providers/provider.ts";

// Resolve the adapters after initialization. They import the session planner, which uses this list.
export const kinProviders = () => [claude, codex, acp, antigravity] as const;

export const kinProviderOf = (
  driver: string | undefined,
):
  | (Pick<KinProvider<never>, "instructionPlacement" | "promptCache"> & {
      readonly backgroundRun?: object;
    })
  | undefined => kinProviders().find((provider) => provider.driver === driver);
