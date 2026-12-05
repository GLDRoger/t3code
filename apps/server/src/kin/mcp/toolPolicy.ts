import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";
import {
  McpProvidersOffered,
  McpToolPolicy,
  type ProvidersOffered,
} from "../../mcp/McpToolPolicy.ts";

export { McpProvidersOffered };

/** A tool call a gate refused before its handler ran; the message is what the caller reads. */
class ToolCallRefused extends Schema.Error<ToolCallRefused>("t3/mcp/ToolCallRefused")({
  ...McpSchema.McpErrorBase.fields,
  _tag: Schema.tag("ToolCallRefused"),
  code: Schema.tag(-32003),
}) {}

const toolCallGateFn =
  <R>(
    refusal: (name: string, args: unknown) => Effect.Effect<string | undefined, never, R>,
    record?: (name: string) => Effect.Effect<void>,
  ): McpServer.middleware.Fn<never, McpSchema.McpErrorBase | ToolCallRefused, R> =>
  (effect, { method, target, payload }) =>
    method !== "tools/call"
      ? effect
      : refusal(
          target,
          Predicate.hasProperty(payload, "arguments") ? payload.arguments : undefined,
        ).pipe(
          Effect.tap((message) =>
            message === undefined ? Effect.void : (record?.(target) ?? Effect.void),
          ),
          Effect.flatMap((message) =>
            message === undefined ? effect : Effect.fail(new ToolCallRefused({ message })),
          ),
        );

export const toolCallAround = <E extends McpSchema.McpErrorBase, R>(
  around: McpServer.middleware.Fn<never, E, R>,
) =>
  McpServer.middleware()(
    (effect, options) => (options.method === "tools/call" ? around(effect, options) : effect),
    { global: true },
  );

export const toolCallGate = <R>(
  admit: (name: string, args: unknown) => Effect.Effect<boolean, never, R>,
  refusal: string | ((args: unknown, name: string) => string),
  record?: (name: string) => Effect.Effect<void>,
) =>
  McpServer.middleware()(
    toolCallGateFn(
      (name, args) =>
        Effect.map(admit(name, args), (admitted) =>
          admitted ? undefined : typeof refusal === "string" ? refusal : refusal(args, name),
        ),
      record,
    ),
    { global: true },
  );

export const toolCallRefusal = <R, CallR>(
  make: Effect.Effect<
    (name: string, args: unknown) => Effect.Effect<string | undefined, never, CallR>,
    never,
    R
  >,
  record?: (name: string) => Effect.Effect<void>,
) =>
  McpServer.middleware()(
    Effect.map(make, (refusal) => toolCallGateFn(refusal, record)),
    { global: true },
  );

export const providersOffered = (offered: ProvidersOffered) =>
  toolCallAround((effect) => Effect.provideService(effect, McpProvidersOffered, offered));

export const toolVisibility = <R>(
  visible: (
    name: string,
    method: McpServer.MiddlewareOptions["method"],
  ) => Effect.Effect<boolean, never, R>,
) => McpServer.visibility(({ target, method }) => visible(target, method), { global: true });

export const toolCallPrepare = <R>(
  prepare: (name: string, args: Record<string, unknown>) => Effect.Effect<void, never, R>,
) =>
  toolCallAround((effect, { target, payload }) => {
    const args = Predicate.hasProperty(payload, "arguments") ? payload.arguments : undefined;
    return Predicate.isObject(args)
      ? prepare(target, args as Record<string, unknown>).pipe(Effect.andThen(effect))
      : effect;
  });

export const layerPolicy = (policy: {
  readonly visible: (name: string) => Effect.Effect<boolean>;
  readonly refusal: (name: string, args: unknown) => Effect.Effect<string | undefined>;
  readonly offered: ProvidersOffered;
}) =>
  Layer.succeed(McpToolPolicy, {
    visible: policy.visible,
    layer: Layer.mergeAll(
      toolVisibility((name, method) =>
        method === "tools/call" ? Effect.succeed(true) : policy.visible(name),
      ),
      providersOffered(policy.offered),
      toolCallRefusal(Effect.succeed(policy.refusal)),
    ),
  });
