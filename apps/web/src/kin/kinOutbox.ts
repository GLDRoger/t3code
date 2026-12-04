import type { KinOutboxStorage } from "@t3tools/client-runtime/kin/kinOutbox";
import { createKinOutboxDelivery } from "@t3tools/client-runtime/kin/kinOutboxDelivery";
import { createKinLocalPreviews } from "@t3tools/client-runtime/kin/kinAttachments";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { getDocumentActivity } from "../lib/documentActivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { kinClient } from "./kinClient";
import { kinWaiting } from "./kinWaiting";

const OUTBOX_KEY = "t3code:kin:outbox";
/** Who each host last said this browser's session is, so a change of person is noticed. */
const PEOPLE_KEY = "t3code:kin:outbox:people";
const People = Schema.fromJsonString(Schema.Record(EnvironmentId, Schema.NullOr(Schema.String)));
const decodePeople = Schema.decodeUnknownOption(People);
const encodePeople = Schema.encodeSync(People);

// Unsent messages survive a reload; the host dedupes a resend by `clientMessageId`.
const localStorageOutbox: KinOutboxStorage = {
  load: async () => {
    try {
      return window.localStorage.getItem(OUTBOX_KEY);
    } catch {
      return null;
    }
  },
  save: async (payload) => {
    window.localStorage.setItem(OUTBOX_KEY, payload);
  },
};

/** Blob copies of the images this tab sent, until their posted message's own copies load. */
export const kinLocalPreviews = createKinLocalPreviews((url) => URL.revokeObjectURL(url));

const delivery = createKinOutboxDelivery({
  runtime: connectionAtomRuntime,
  registry: appAtomRegistry,
  kinClient,
  presentationsAtom: environmentPresentations.presentationsAtom,
  storage: localStorageOutbox,
  makeId: randomUUID,
  isForeground: () => getDocumentActivity().visible,
});
export const { kinOutbox } = delivery;
const { retry } = delivery;

/** Delivers waiting sends for every connected environment, retrying with backoff. */
export const deliverKinOutbox = (): Promise<void> => retry.run();

/** The host said who this session is: unsent messages another person wrote here go unsent. */
export async function syncKinOutboxIdentity(
  environmentId: EnvironmentId,
  identity: string | null,
): Promise<void> {
  let people: Record<EnvironmentId, string | null> = {};
  try {
    people = Option.getOrElse(
      decodePeople(window.localStorage.getItem(PEOPLE_KEY) ?? "{}"),
      () => ({}),
    );
  } catch {}
  const previous = people[environmentId];
  if (previous !== identity) {
    try {
      window.localStorage.setItem(
        PEOPLE_KEY,
        encodePeople({ ...people, [environmentId]: identity }),
      );
    } catch {}
  }
  void kinWaiting.keepPerson(environmentId, identity);
  // A browser that never noted a person here held only that session's messages.
  await kinOutbox.syncIdentity(
    environmentId,
    identity,
    previous !== undefined && previous !== identity,
  );
}

let started = false;

/** Loads the saved outbox and sends it whenever a host comes back or the tab returns. Idempotent. */
export function startKinOutbox(): void {
  if (started) return;
  started = true;
  delivery.followSessions();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void retry.resume();
    else retry.pause();
  });
}
