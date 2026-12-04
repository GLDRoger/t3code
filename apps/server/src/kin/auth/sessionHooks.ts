import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SessionStore from "../../auth/SessionStore.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import type * as Ref from "effect/Ref";
import type { AuthClientSession, AuthSessionId } from "@t3tools/contracts";
import { allowsGeneralSession, allowsSessionToken } from "../tasksKey/audience.ts";

// Keep the store's connected-socket check and its clock sample before the strict cutoff.
const activeSessionLookup =
  (load: (sessionId: AuthSessionId) => Effect.Effect<Option.Option<AuthClientSession>, unknown>) =>
  (sessionId: AuthSessionId) =>
    Effect.all([load(sessionId), DateTime.now]).pipe(
      Effect.map(([found, now]) =>
        Option.flatMap(found, ({ expiresAt, sessionId, subject, method, scopes }) =>
          expiresAt.epochMilliseconds > now.epochMilliseconds && allowsGeneralSession(scopes)
            ? Option.some({ sessionId, subject, method, scopes })
            : Option.none(),
        ),
      ),
      Effect.mapError(
        (cause) => new SessionStore.SessionCredentialVerificationError({ sessionId, cause }),
      ),
    );

export type GetActiveSession = ReturnType<typeof activeSessionLookup>;

// Persisted keys stay endpoint-only even when Avalon Flow is off.
const audience = { allowsGeneralSession, allowsSessionToken, activeSessionLookup };

export class SessionHooks extends Context.Reference<{
  readonly audience: typeof audience;
  readonly recordRepair: (
    thumbprint: string,
    linkId: string,
  ) => Effect.Effect<void, PersistenceSqlError>;
  readonly wrap: (notifications: {
    readonly connectedSessionsRef: Ref.Ref<Map<AuthSessionId, number>>;
    readonly emitRemoved: (sessionId: AuthSessionId) => Effect.Effect<void>;
  }) => (store: SessionStore.SessionStore["Service"]) => SessionStore.SessionStore["Service"];
  readonly checkExchange: (
    thumbprint: string | undefined,
    grant: {
      readonly method: string;
      readonly proofKeyThumbprint?: string;
      readonly pairingLinkId?: string;
    },
  ) => Effect.Effect<boolean, PersistenceSqlError>;
  /** A session a pairing credential was exchanged for; only these can resolve to a Kin person. */
  readonly recordPairedSession: (
    sessionId: AuthSessionId,
    grant: { readonly method: string; readonly pairingLinkId?: string },
  ) => Effect.Effect<void, PersistenceSqlError>;
  /** Whether revoking a keyed client for this caller ends only that session, not the device. */
  readonly revokesSessionOnly: (
    callerSessionId: AuthSessionId | undefined,
  ) => Effect.Effect<boolean, PersistenceSqlError>;
}>("kin/auth/SessionHooks", {
  defaultValue: () => ({
    audience,
    recordRepair: () =>
      Effect.fail(
        new PersistenceSqlError({
          operation: "ProofKeySessions.recordRepair",
          detail: "Avalon Flow is disabled",
        }),
      ),
    wrap: () => (store) => store,
    checkExchange: () => Effect.succeed(true),
    recordPairedSession: () => Effect.void,
    revokesSessionOnly: () => Effect.succeed(false),
  }),
}) {}

/**
 * Kin's session hooks for a host CLI's auth. Here, not in authHooks.ts, because T3's auth module
 * reads it while loading; ProofKeySessions imports T3's auth, so it loads when built.
 */
export const cliAuthHooks = Layer.unwrap(
  Effect.promise(() => import("./ProofKeySessions.ts")).pipe(
    Effect.map(({ layerCli }) => layerCli),
  ),
);
