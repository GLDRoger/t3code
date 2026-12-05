import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { KinModelName } from "../kinCardPresentation.ts";
import { kinListedModelName, type KinModelProviders } from "../kinLeadPresentation.ts";

export function makeKinModelNameHooks(deps: {
  readonly providersValueAtom: (environmentId: EnvironmentId) => Atom.Atom<KinModelProviders>;
}) {
  /** A model id as Settings names it on this environment, or null where it has no name. */
  function useKinModelName(environmentId: EnvironmentId): KinModelName {
    const providers = useAtomValue(deps.providersValueAtom(environmentId));
    return (model) => kinListedModelName(model, providers);
  }

  return { useKinModelName };
}
