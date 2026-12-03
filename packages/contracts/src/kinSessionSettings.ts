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
