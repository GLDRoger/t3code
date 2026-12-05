import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { McpServer } from "effect/ai";
import type { ServerProvider, ServerSettings } from "@t3tools/contracts";

export type ProvidersOffered = (
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
) => Effect.Effect<ReadonlyArray<ServerProvider>>;

/** Defaults to every provider and model the host offers. */
export const McpProvidersOffered = Context.Reference<ProvidersOffered>(
  "t3/mcp/McpProvidersOffered",
  { defaultValue: () => (_settings, providers) => Effect.succeed(providers) },
);

/** A host may provide request middleware and a matching discovery filter. */
export const McpToolPolicy = Context.Reference<
  | {
      readonly visible: (name: string) => Effect.Effect<boolean>;
      readonly layer: Layer.Layer<never, never, McpServer.McpServer>;
    }
  | undefined
>("t3/mcp/McpToolPolicy", { defaultValue: () => undefined });

export const layerToolPolicy = Layer.unwrap(
  Effect.map(McpToolPolicy, (policy) => policy?.layer ?? Layer.empty),
);
