import type * as Settings from "@t3tools/contracts/settings";

import { deepMerge, type DeepPartial } from "./Struct.ts";

type KinMergePatch = DeepPartial<Omit<Settings.ServerSettings, "kinBackgroundModelSelection">> &
  Pick<Settings.ServerSettingsPatch, "kinBackgroundModelSelection">;

export function mergeKinSettings(current: Settings.ServerSettings, patch: KinMergePatch) {
  // The host's settings file, not a client patch, controls upkeep.
  const { kinSessionUpkeep: _hostOnly, kinBackgroundModelSelection, ...rest } = patch;
  const { kinBackgroundModelSelection: previous, ...next } = deepMerge(current, rest);
  const model = kinBackgroundModelSelection === undefined ? previous : kinBackgroundModelSelection;
  return model === undefined || model === "default"
    ? next
    : { ...next, kinBackgroundModelSelection: model };
}

type HiddenChange = NonNullable<Settings.ServerSettingsPatch["setModelsHidden"]>[number];
type Preferences = Settings.ModelPreferences["providerModelPreferences"][HiddenChange["provider"]];

export function mergeModelRefusal(
  preferences: Preferences,
  change: HiddenChange,
  hiddenModels: ReadonlyArray<string>,
) {
  // A refusal cannot replace a manual hide or an earlier refusal.
  if (change.refusedAt !== undefined && preferences.hiddenModels.includes(change.model)) return;
  const { refusedAt: previous, ...kept } = preferences;
  const refusedAt = { ...previous };
  if (!change.hidden) delete refusedAt[change.model];
  else if (change.refusedAt !== undefined) refusedAt[change.model] = change.refusedAt;
  return { ...kept, hiddenModels, ...(Object.keys(refusedAt).length === 0 ? {} : { refusedAt }) };
}
