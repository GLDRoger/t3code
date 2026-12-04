import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, KinReachParty } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { squashAtomCommandFailure } from "../../state/runtime.ts";
import { KIN_REACH_COPY, kinReachProblem, type KinReachInput } from "../kinReach.ts";
import type { KinScreenTarget } from "../kinScreenReads.ts";
import type { KinHookApp } from "./kinHookApp.ts";

interface KinReachPair {
  readonly a: KinReachParty;
  readonly b: KinReachParty;
  readonly names: readonly [string, string];
}

export function makeKinReachHooks<R, ER>(app: KinHookApp<R, ER>) {
  const { kinClient, registry, useAtomCommand } = app;

  /** Owners and co-owners only, as the host's `kin.reach.*` are; anyone else is shown nothing. */
  const useMayRestrict = (environmentId: EnvironmentId) =>
    useAtomValue(kinClient.reachSet.permissionAtom(environmentId));

  /** The restrictions, people and agents, once all three are read; what was read stays up. */
  function useKinReachData({ environmentId, orgId }: KinScreenTarget) {
    const reachAtom = kinClient.reach({ environmentId, input: { orgId } });
    const reach = useAtomValue(reachAtom);
    const people = useAtomValue(kinClient.people({ environmentId, input: { orgId } }));
    const leads = useAtomValue(kinClient.leads({ environmentId, input: { orgId } }));
    const heldReach = Option.getOrNull(AsyncResult.value(reach));
    const heldPeople = Option.getOrNull(AsyncResult.value(people));
    const heldLeads = Option.getOrNull(AsyncResult.value(leads));
    const input: KinReachInput | null =
      heldReach === null || heldPeople === null || heldLeads === null
        ? null
        : { reach: heldReach, people: heldPeople.people, agents: heldLeads.leads };
    const set = useAtomCommand(kinClient.reachSet, { reportFailure: false });
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<{ readonly text: string; readonly failed: boolean } | null>(
      null,
    );

    const change = async (pair: KinReachPair, restricted: boolean) => {
      if (busy) return;
      setBusy(true);
      setNote(null);
      const result = await set({
        environmentId,
        input: { orgId, a: pair.a, b: pair.b, restricted },
      });
      setBusy(false);
      if (AsyncResult.isSuccess(result)) {
        registry.refresh(reachAtom);
        const [a, b] = pair.names;
        setNote({
          text: restricted ? KIN_REACH_COPY.done(a, b) : KIN_REACH_COPY.lifted(a, b),
          failed: false,
        });
        return;
      }
      setNote({
        text: kinReachProblem(
          AsyncResult.isFailure(result) ? squashAtomCommandFailure(result) : null,
        ),
        failed: true,
      });
    };

    return {
      input,
      failed:
        input === null &&
        (AsyncResult.isFailure(reach) ||
          AsyncResult.isFailure(people) ||
          AsyncResult.isFailure(leads)),
      busy,
      note,
      change,
    };
  }

  return { useMayRestrict, useKinReachData };
}
