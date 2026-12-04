import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { environmentSessionGenerationAtom } from "../state/runtime.ts";
import type { KinClient } from "./kinClient.ts";
import { kinDocRefInput } from "./kinDocs.ts";
import {
  classifyKinSendFailure,
  createKinOutbox,
  kinOutboxIdentity,
  type KinOutboxStorage,
} from "./kinOutbox.ts";
import { createKinOutboxRetry } from "./kinOutboxRetry.ts";
import { runKinCommand } from "./kinRunCommand.ts";

/** Held chat messages and their delivery for web and phone; each app wakes and pauses `retry`. */
export function createKinOutboxDelivery<R, ER>(platform: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly kinClient: Pick<KinClient, "send" | "orgs">;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly storage: KinOutboxStorage;
  readonly makeId: () => string;
  readonly isForeground: () => boolean;
}) {
  const { registry, kinClient, presentationsAtom } = platform;
  const identityFor = (get: AtomRegistry.AtomRegistry["get"], environmentId: EnvironmentId) =>
    kinOutboxIdentity(
      AsyncResult.getOrElse(get(kinClient.orgs({ environmentId, input: {} })), () => null),
    );

  const kinOutbox = createKinOutbox({
    registry,
    storage: platform.storage,
    makeId: platform.makeId,
    identity: (environmentId) => identityFor((atom) => registry.get(atom), environmentId),
    send: async (record) => {
      const result = await runKinCommand(registry, kinClient.send, {
        environmentId: record.environmentId,
        input: {
          chatId: record.chatId,
          clientMessageId: record.clientMessageId,
          body: record.body,
          ...(record.attachments === undefined ? {} : { attachments: record.attachments }),
          ...(record.mentions === undefined ? {} : { mentions: record.mentions }),
          ...(record.refs === undefined ? {} : { refs: record.refs.map(kinDocRefInput) }),
        },
      });
      return result._tag === "Success"
        ? { _tag: "sent", message: result.value }
        : classifyKinSendFailure(Cause.squash(result.cause));
    },
  });

  const connectedEnvironments = Atom.make((get) => {
    const connected = new Set<EnvironmentId>();
    for (const [environmentId, presentation] of get(presentationsAtom)) {
      if (presentation.connection.phase === "connected") connected.add(environmentId);
    }
    return connected;
  });

  // One key per connected environment and session (a reconnect is new even if the presentation
  // stayed connected). While nothing waits the last key stays, so a send in flight is not new.
  const connectedSessionsAtom = Atom.make((get) => {
    const sessions = new Map<string, string>();
    const previous = Option.getOrUndefined(get.self<typeof sessions>());
    for (const environmentId of get(connectedEnvironments)) {
      const generation = get(environmentSessionGenerationAtom(platform.runtime, environmentId));
      const session = `${environmentId}\u0000${generation}\u0000`;
      const key = get(kinOutbox.waitingAtom(environmentId))
        ? `${session}${JSON.stringify(identityFor(get, environmentId) ?? "")}`
        : (previous?.get(session) ?? `${session}""`);
      sessions.set(session, key);
    }
    return sessions;
  }).pipe(Atom.withLabel("kin:outbox:sessions"));

  const retry = createKinOutboxRetry({
    isForeground: platform.isForeground,
    deliver: () => kinOutbox.deliverConnected(() => registry.get(connectedEnvironments)),
  });

  return {
    kinOutbox,
    retry,
    /** Sends what waits whenever a host's session comes or changes; returns the unsubscribe. */
    followSessions: () =>
      registry.subscribe(
        connectedSessionsAtom,
        (sessions) => void retry.sessionsChanged(new Set(sessions.values())),
        { immediate: true },
      ),
  };
}
