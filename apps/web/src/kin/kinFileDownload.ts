import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { mintMediaTicket } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "../state/session";

// A link can't carry a bearer or DPoP header, so a token connection adds a minutes-long media ticket.
const fileLinkAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return Effect.gen(function* () {
        const ticket =
          prepared.httpAuthorization === null
            ? null
            : Redacted.value((yield* mintMediaTicket(prepared)).ticket);
        return { httpBaseUrl: prepared.httpBaseUrl, ticket };
      });
    })
    .pipe(Atom.withLabel(`kin-files-link:${environmentId}`)),
);

/** The address a Files download opens on this connection, or null when it can't be had. */
export function kinFileDownloadUrl(environmentId: EnvironmentId, path: string) {
  const atom = fileLinkAtom(environmentId);
  appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.map((link) => {
        const url = resolveAssetUrl(link.httpBaseUrl, path);
        if (url === null || link.ticket === null) return url;
        const withTicket = new URL(url);
        withTicket.searchParams.set("wsTicket", link.ticket);
        return withTicket.toString();
      }),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}
