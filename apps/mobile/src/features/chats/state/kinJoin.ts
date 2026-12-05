import { connectionRoutes } from "@t3tools/client-runtime/connection";
import {
  kinJoinFailureMessage,
  kinJoinStanding,
  type KinJoinStanding,
  type KinJoinTarget,
} from "@t3tools/client-runtime/kin/kinJoin";
import { sendInvitesWith } from "@t3tools/client-runtime/kin/kinInviteOnboarding";
import type { EnvironmentId } from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { fetch as expoFetch } from "expo/fetch";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../../../connection/catalog";
import { connectPairingUrl } from "../../../connection/onboarding";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";
import { readEnvironmentChatOnly, whenEnvironmentSessionKnown } from "./kinChatOnly";
import { kinClient } from "./kinClient";

// Every phone join spends its link through joinKin below.
sendInvitesWith((url, options) => expoFetch(String(url), options));

/** The team just joined, until the person confirms the name it gave them there. */
export const kinJoinedNameAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);

// A join that connected but whose session never answered still lands; the app corrects itself.
const SESSION_WAIT_MS = 8_000;

/** Where this phone already stands with the Kin a link points at; read before the link is spent. */
export function readKinJoinStanding(target: KinJoinTarget): KinJoinStanding {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const { entries } = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  return kinJoinStanding(
    target,
    [...entries].map(([environmentId, entry]) => ({
      environmentId,
      httpBaseUrls: connectionRoutes(entry).flatMap((route) => {
        const profile = Option.getOrNull(route.profile);
        return profile !== null && "httpBaseUrl" in profile ? [profile.httpBaseUrl] : [];
      }),
      chatOnly: readEnvironmentChatOnly(environmentId),
      connected: presentations.get(environmentId)?.connection.phase === "connected",
    })),
  );
}

/** Spends the link for a teammate's session and waits until the app knows what that session is. */
export async function joinKin(
  target: KinJoinTarget,
): Promise<
  | { readonly ok: true; readonly environmentId: EnvironmentId }
  | { readonly ok: false; readonly problem: string }
> {
  const result = await runAtomCommand(
    appAtomRegistry,
    connectPairingUrl,
    { pairingUrl: target.link },
    { reportFailure: false },
  );
  if (!AsyncResult.isSuccess(result)) {
    return { ok: false, problem: kinJoinFailureMessage(Cause.squash(result.cause)) };
  }
  await Promise.race([
    whenEnvironmentSessionKnown(result.value),
    new Promise((resolve) => setTimeout(resolve, SESSION_WAIT_MS)),
  ]);
  // The same computer may have been this phone's as someone else a moment ago: ask who we are now.
  appAtomRegistry.refresh(kinClient.orgs({ environmentId: result.value, input: {} }));
  appAtomRegistry.set(kinJoinedNameAtom, result.value);
  return { ok: true, environmentId: result.value };
}
