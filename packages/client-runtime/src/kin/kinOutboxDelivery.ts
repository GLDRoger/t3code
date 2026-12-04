import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
  // The directory query drops the last person's answer when the host is paired as someone else.
  const sessionOrgsAtom = (environmentId: EnvironmentId) =>
    kinClient.orgs({ environmentId, input: {} });

  const kinOutbox = createKinOutbox({
    registry,
    storage: platform.storage,
    makeId: platform.makeId,
    identity: (environmentId) =>
      kinOutboxIdentity(
        AsyncResult.getOrElse(registry.get(sessionOrgsAtom(environmentId)), () => null),
      ),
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

  const connectedEnvironments = (): ReadonlySet<EnvironmentId> => {
    const connected = new Set<EnvironmentId>();
    for (const [environmentId, presentation] of registry.get(presentationsAtom)) {
      if (presentation.connection.phase === "connected") connected.add(environmentId);
    }
    return connected;
  };

  // One key per connected environment and session, so a reconnect reads as new even when the
  // presentation never leaves "connected"; with who the session is while a send waits on that.
  const connectedSessionsAtom = Atom.make((get): string => {
    const keys: string[] = [];
    for (const [environmentId, presentation] of get(presentationsAtom)) {
      if (presentation.connection.phase !== "connected") continue;
      const generation = get(environmentSessionGenerationAtom(platform.runtime, environmentId));
      const identity = get(kinOutbox.waitingAtom(environmentId))
        ? kinOutboxIdentity(AsyncResult.getOrElse(get(sessionOrgsAtom(environmentId)), () => null))
        : undefined;
      keys.push(`${environmentId}\u0000${generation}\u0000${JSON.stringify(identity ?? "")}`);
    }
    return keys.join("\n");
  }).pipe(Atom.withLabel("kin:outbox:sessions"));

  const retry = createKinOutboxRetry({
    isForeground: platform.isForeground,
    deliver: () => kinOutbox.deliverConnected(connectedEnvironments),
  });

  return {
    kinOutbox,
    retry,
    /** Sends what waits whenever a host's session comes or changes; returns the unsubscribe. */
    followSessions: () =>
      registry.subscribe(
        connectedSessionsAtom,
        (keys) => void retry.sessionsChanged(new Set(keys === "" ? [] : keys.split("\n"))),
        { immediate: true },
      ),
  };
}
