import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { NonNegativeInt } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const KinSessionCompactAtTokens = NonNegativeInt.pipe(
  Schema.decodeTo(
    NonNegativeInt,
    SchemaTransformation.transform({
      decode: (tokens) => Math.min(800_000, Math.max(100_000, tokens)),
      encode: (tokens) => tokens,
    }),
  ),
);

// Change the built-in model for Kin background checks here.
export const DEFAULT_KIN_BACKGROUND_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
  options: [{ id: "effort", value: "medium" }],
};

const withDefault = Schema.withDecodingDefault;
const on = Schema.Boolean.pipe(withDefault(Effect.succeed(true)));
const off = Schema.Boolean.pipe(withDefault(Effect.succeed(false)));
const togglePatch = Schema.optionalKey(Schema.Boolean);
const Placement = Schema.Literals(["first_block", "system"]);
/**
 * @deprecated Read by nothing since Kin lost its code mode: a session with Kin always opens to Kin.
 * Kept so saved settings and older builds decode; it goes once no supported build predates that.
 */
export const KinStartList = Schema.Literals(["lastUsed", "threads", "kin"]);
export type KinStartList = typeof KinStartList.Type;
export const startList = KinStartList.pipe(withDefault(Effect.succeed("lastUsed" as const)));
export const startListPatch = Schema.optionalKey(KinStartList);
// Absent uses the built-in selection; null uses each agent’s own model.
export const backgroundModel = Schema.optionalKey(Schema.NullOr(ModelSelection));
export const backgroundModelPatch = Schema.optionalKey(
  Schema.Union([backgroundModel.schema, Schema.Literal("default")]),
);
/** Hidden models the provider refused here, with when (epoch ms); un-hiding one clears it. */
export const refusedModelTimes = Schema.optionalKey(Schema.Record(Schema.String, Schema.Number));
export const hiddenModelPatch = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({
    ...fields,
    hidden: Schema.Boolean,
    refusedAt: Schema.optionalKey(Schema.Number),
  });

export const kinServerSettingsFields = {
  /** Experimental: agents may also run on Codex models, confined to their tools in every chat. */
  kinNonClaudeAgents: off,
  kinTriggerSendOnly: on,
  /** A turn's progress updates leave the chat once its reply is posted; nothing is deleted. */
  kinClearUpdatesAfterReply: off,
  kinInstructionPlacement: Placement.pipe(withDefault(Effect.succeed("first_block" as const))),
  kinSessionCarry: on,
  // Host-local: only the host's own settings file sets these; no client patch carries them.
  // On: live captures showed every copy reading its parent's whole cached prefix.
  kinSessionFork: on,
  kinFirstReader: off,
  kinFirstReaderInstructsAt: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).pipe(
    withDefault(Effect.succeed(0.3)),
  ),
  kinForkShortCache: off,
  kinSessionUpkeep: on,
  kinSessionCompactAtTokens: KinSessionCompactAtTokens.pipe(withDefault(Effect.succeed(500_000))),
};

export const kinServerSettingsPatchFields = {
  kinNonClaudeAgents: togglePatch,
  kinTriggerSendOnly: togglePatch,
  kinClearUpdatesAfterReply: togglePatch,
  kinInstructionPlacement: Schema.optionalKey(Placement),
  kinSessionCarry: togglePatch,
  // Accepted for older clients; ignored when applying a patch.
  kinSessionUpkeep: togglePatch,
  kinSessionCompactAtTokens: Schema.optionalKey(KinSessionCompactAtTokens),
};
