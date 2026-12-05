import { AuthAccessWriteScope, EnvironmentAuthenticatedPrincipal } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as Cookies from "effect/http/Cookies";
import { isChatOnly } from "../../auth/chatOnlyConfig.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../../auth/http.ts";
import * as KinEnabled from "../KinEnabled.ts";

export const makeSignOut = Effect.fnUntraced(function* (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  { cookieName, legacyCookieName }: SessionStore.SessionStore["Service"],
) {
  const { enabled } = yield* KinEnabled.KinEnabled.pipe(Effect.provide(KinEnabled.layer));
  return Effect.fn("environment.auth.signOut")(
    function* () {
      yield* annotateEnvironmentRequest("signOut");
      const session = yield* EnvironmentAuthenticatedPrincipal;
      if (!(enabled && isChatOnly([...session.scopes]))) {
        // This endpoint's contract only declares an internal error, even for a scope refusal.
        yield* requireEnvironmentScope(AuthAccessWriteScope).pipe(
          Effect.catchTags({
            EnvironmentScopeRequiredError: (error) =>
              failEnvironmentInternal("client_session_revoke_failed", undefined, error.message),
          }),
        );
      }
      const revoked = yield* auth.revokeSession(session.sessionId);
      const options = { httpOnly: true, path: "/", sameSite: "lax" } as const;
      let expired = Cookies.empty;
      for (const name of [cookieName, legacyCookieName]) {
        if (name === undefined) continue;
        expired = yield* Effect.fromResult(Cookies.expireCookie(expired, name, options)).pipe(
          Effect.catch(() => failEnvironmentInternal("browser_session_cookie_failed")),
        );
      }
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.mergeCookies(response, expired)),
      );
      return { revoked };
    },
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("client_session_revoke_failed", error),
    ),
  );
});
