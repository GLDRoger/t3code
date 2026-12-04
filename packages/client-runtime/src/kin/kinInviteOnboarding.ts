import {
  type EnvironmentId,
  KIN_INVITE_ACCEPT_ROUTE,
  KinInviteAcceptResult,
} from "@t3tools/contracts";
import { resolveKinInviteTarget } from "@t3tools/shared/kinJoinLink";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { BearerConnectionCredential, BearerConnectionRegistration } from "../connection/catalog.ts";
import { mapRemoteEnvironmentError } from "../connection/errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import { executeEnvironmentHttpRequest, type RemoteEnvironmentRequestError } from "../rpc/http.ts";

export const KIN_JOIN_LINK_SPENT =
  "This link has already been used or has expired. Ask your team for a new one.";

const KIN_JOIN_DEVICE_LIMIT_TITLE = "You already have 10 devices signed in";
export const KIN_JOIN_DEVICE_LIMIT = `${KIN_JOIN_DEVICE_LIMIT_TITLE}. Remove one in Your devices, then ask for a new link.`;

/** The host answers 400 for a used, expired or revoked invite alike, so one sentence covers them. */
export function mapKinInviteError(error: RemoteEnvironmentRequestError): ConnectionAttemptError {
  if (
    error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
    (error.status === 400 || error.status === 409)
  ) {
    return new ConnectionBlockedError({
      reason: "authentication",
      detail: error.status === 409 ? KIN_JOIN_DEVICE_LIMIT : KIN_JOIN_LINK_SPENT,
      hop: "server",
    });
  }
  return mapRemoteEnvironmentError(error);
}

/** A web-pasted invite may only add a new environment; checked before the invite is spent. */
export const refuseSavedEnvironment = Effect.fn("kin.refuseSavedEnvironment")(function* (
  input: { readonly newEnvironmentOnly?: true },
  environmentId: EnvironmentId,
) {
  if (!input.newEnvironmentOnly) return;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
  if (saved !== undefined) {
    return yield* EnvironmentRegistry.environmentAlreadySavedError(
      saved.target._tag === "PrimaryConnectionTarget",
    );
  }
});

// React Native's own fetch follows redirects whatever it is asked, so the phone sends with Expo's.
let inviteFetch: typeof globalThis.fetch | undefined;
export const sendInvitesWith = (fetchFn: typeof globalThis.fetch) => {
  inviteFetch = fetchFn;
};

/** A teammate's invite link, redeemed for a chat-only session instead of a device code. */
export const readTarget = (pairingUrl: string | undefined) =>
  Effect.try({
    try: () => inviteTarget(pairingUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        ...(cause instanceof Error
          ? detailFromError(cause)
          : translatableDetail(msg("The pairing details are invalid."))),
      }),
  });

function inviteTarget(pairingUrl: string | undefined) {
  const target = resolveKinInviteTarget(pairingUrl);
  if (target === null) return null;
  const requestUrl = environmentEndpointUrl(target.httpBaseUrl, KIN_INVITE_ACCEPT_ROUTE);
  return {
    ...target,
    redeem: Effect.fn("clientRuntime.authorization.acceptRemoteKinInvite")(function* (
      route: Pick<BearerConnectionRegistration, "target" | "profile">,
      label?: string,
    ) {
      // Never fall back to React Native's fetch: it would follow a redirect with the secret.
      if (inviteFetch === undefined && globalThis.navigator?.product === "ReactNative") {
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("The pairing details are invalid.")),
        });
      }
      const { accessToken } = yield* executeEnvironmentHttpRequest(
        requestUrl,
        10_000,
        HttpClientRequest.post(requestUrl).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            secret: target.credential,
            ...(label ? { label: label.slice(0, 80) } : {}),
          }),
          (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk).execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(KinInviteAcceptResult)),
          // A redirect would carry the secret elsewhere; unfollowed, it fails as any other status.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          inviteFetch === undefined
            ? (request) => request
            : Effect.provideService(FetchHttpClient.Fetch, inviteFetch),
        ),
      ).pipe(Effect.mapError(mapKinInviteError));
      return new BearerConnectionRegistration({
        ...route,
        credential: new BearerConnectionCredential({ token: accessToken }),
      });
    }),
  };
}

type KinInviteTarget = NonNullable<ReturnType<typeof inviteTarget>>;
export const isTarget = (target: object): target is KinInviteTarget => "redeem" in target;
