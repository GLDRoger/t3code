import type { KinCapability, ServerSettings } from "@t3tools/contracts";
import type * as Layer from "effect/Layer";
import type { CacheUsage } from "../../../host/cacheParts.ts";
import { kinProviderOf } from "../providers.ts";

/**
 * Everything a provider contributes to Kin: its driver, its names for the built-ins Kin relies on
 * (one it lacks is left out, and `KIN_PROVIDER_FACTS` says so), and `install`, which tells
 * `KinSessions` whether the model in use can look a tool up and applies its plan to the T3 seam
 * its adapter runs sessions through. All else is shared.
 */
export interface KinProvider<Seam, CacheFrame = never> {
  readonly driver: string;
  /** Deferred tools are found by the provider, by Kin, or not deferred at all (`none`). */
  readonly lookup: "provider" | "kin" | "none";
  /** Whether per-turn context can go in a side channel beside the person's message. */
  readonly turnContextBeside: boolean;
  readonly capabilities: Partial<Readonly<Record<KinCapability, ReadonlyArray<string>>>>;
  readonly instructionPlacement: InstructionPlacement;
  /** Wraps the adapter with isolation for sessions that run outside a lead turn. */
  readonly backgroundRun?: KinProvider<Seam, CacheFrame>["install"];
  readonly promptCache?: {
    readonly lifetimeMs: number;
    readonly readCounts: (frame: CacheFrame) => CacheUsage | undefined;
  };
  readonly install: <E, R>(base: Layer.Layer<Seam, E, R>) => Layer.Layer<Seam, unknown, unknown>;
}

/** Placement of a stable, cacheable instruction block on a provider's request. */
export type InstructionPlacement = "system" | "leadingBlock";

export const instructionPlacement = (
  driver: string,
  hostPlacement?: ServerSettings["kinInstructionPlacement"],
): InstructionPlacement =>
  hostPlacement === "system" ? "system" : (kinProviderOf(driver)?.instructionPlacement ?? "system");
