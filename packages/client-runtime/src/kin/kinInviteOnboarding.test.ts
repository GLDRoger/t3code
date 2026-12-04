import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  KIN_INVITE_ACCEPT_ROUTE,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  KIN_JOIN_DEVICE_LIMIT,
  KIN_JOIN_LINK_SPENT,
  mapKinInviteError,
} from "./kinInviteOnboarding.ts";
import { BearerConnectionCredential, BearerConnectionProfile } from "../connection/catalog.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import { BearerConnectionTarget } from "../connection/model.ts";
import * as Onboarding from "../connection/onboarding.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import { layerRemoteHttpClient, RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";

const INVITE_LINK = "https://remote.example.test/kin/invite#org.invite.secret";
const environmentId = EnvironmentId.make("environment-paired");
const savedTarget = new BearerConnectionTarget({
  environmentId,
  connectionId: "bearer:environment-paired:https://remote.example.test",
  label: "Saved",
});

function layerInviteOnboarding(
  calls: Array<{ readonly url: string; readonly init: RequestInit }>,
  saved: ReadonlyArray<BearerConnectionTarget> = [],
) {
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/.well-known/t3/environment")) {
      return Promise.resolve(
        Response.json({
          environmentId,
          label: "Paired environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        }),
      );
    }
    if (url.endsWith(KIN_INVITE_ACCEPT_ROUTE)) {
      return Promise.resolve(
        Response.json({
          orgId: "test-team",
          person: {
            personId: "test-person",
            orgId: "test-team",
            handle: "teammate",
            displayName: "Test Teammate",
            githubLogin: null,
          },
          sessionId: "test-session",
          accessToken: "teammate-token",
          expiresAt: "2030-01-01T00:00:00.000Z",
        }),
      );
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;
  const profile = new BearerConnectionProfile({
    connectionId: savedTarget.connectionId,
    environmentId,
    label: savedTarget.label,
    httpBaseUrl: "https://remote.example.test/",
    wsBaseUrl: "wss://remote.example.test/",
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(ClientCapabilities.ClientPresentation, { metadata: { label: "T3 Code Test" } }),
    layerRemoteHttpClient(fetchFn),
    Layer.mock(Persistence.ConnectionTargetStore)({
      list: Effect.succeed(saved),
      listDisabled: Effect.succeed([]),
    }),
    Layer.mock(Persistence.ConnectionRegistrationStore)({
      register: () => Effect.void,
      setEnabled: () => Effect.void,
    }),
    Layer.mock(Persistence.EnvironmentCacheStore)({}),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({
      get: () => Effect.succeedSome(profile),
    }),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({ put: () => Effect.void }),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
    Layer.mock(Connectivity.Connectivity)({ status: Effect.succeed("online") }),
    Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
    Layer.mock(ConnectionWakeups.ConnectionWakeups)({ changes: Stream.never }),
  );
  return Onboarding.layer.pipe(
    Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
  );
}

describe("redeeming a teammate's invite while connecting", () => {
  it.effect("redeems a teammate invite without exchanging its secret as a device code", () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      const registration = yield* Onboarding.preparePairingRegistration({
        pairingUrl: INVITE_LINK,
        newEnvironmentOnly: true,
      }).pipe(Effect.provide(layerInviteOnboarding(calls)));

      expect(registration.credential).toEqual(
        new BearerConnectionCredential({ token: "teammate-token" }),
      );
      expect(calls.map(({ url }) => url)).toEqual([
        "https://remote.example.test/.well-known/t3/environment",
        `https://remote.example.test${KIN_INVITE_ACCEPT_ROUTE}`,
      ]);
      const body = calls[1]?.init.body;
      expect(
        JSON.parse(body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body)),
      ).toEqual({ secret: "org.invite.secret", label: "T3 Code Test" });
    }),
  );

  it.effect("keeps a link reader exception a typed failure and sends nothing", () => {
    const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    const canParse = URL.canParse;
    return Effect.gen(function* () {
      Reflect.deleteProperty(URL, "canParse");
      const exit = yield* Onboarding.preparePairingRegistration({
        pairingUrl: INVITE_LINK,
        newEnvironmentOnly: true,
      }).pipe(Effect.provide(layerInviteOnboarding(calls)), Effect.exit);

      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: { reasons: [{ _tag: "Fail", error: { _tag: "ConnectionBlockedError" } }] },
      });
      expect(exit).toMatchObject({
        cause: { reasons: [{ error: { reason: "configuration" } }] },
      });
      expect(calls).toEqual([]);
    }).pipe(Effect.ensuring(Effect.sync(() => Object.assign(URL, { canParse }))));
  });

  it.effect(
    "refuses to reactivate a switched-off saved environment before redeeming the invite",
    () => {
      const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
      return Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        yield* registry.start;
        yield* registry.setEnabled(environmentId, false);
        const before = yield* SubscriptionRef.get(registry.entries);
        expect(before.get(environmentId)).toMatchObject({ target: savedTarget, enabled: false });

        const error = yield* onboarding
          .registerPairing({ pairingUrl: INVITE_LINK, newEnvironmentOnly: true })
          .pipe(Effect.flip);

        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(error.message).toContain(
          "Remove it in Settings → Environments to join with this link.",
        );
        expect(yield* SubscriptionRef.get(registry.entries)).toEqual(before);
        expect(calls.map((call) => call.url)).toEqual([
          "https://remote.example.test/.well-known/t3/environment",
        ]);
      }).pipe(Effect.provide(layerInviteOnboarding(calls, [savedTarget])));
    },
  );
});

describe("mapKinInviteError", () => {
  const requestUrl = "https://kin.example.test/kin/invites/accept";

  it("says a refused invite is used or expired, and leaves outages as retryable", () => {
    expect(
      mapKinInviteError(
        new RemoteEnvironmentAuthUndeclaredStatusError({ status: 400, requestUrl }),
      ),
    ).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: KIN_JOIN_LINK_SPENT,
    });
    // A full set of devices is said as such, not as a used link.
    expect(
      mapKinInviteError(
        new RemoteEnvironmentAuthUndeclaredStatusError({ status: 409, requestUrl }),
      ),
    ).toMatchObject({ _tag: "ConnectionBlockedError", detail: KIN_JOIN_DEVICE_LIMIT });
    // Kin switched off answers 503: the link is not spent, so it must not read as used.
    expect(
      mapKinInviteError(
        new RemoteEnvironmentAuthUndeclaredStatusError({ status: 503, requestUrl }),
      ),
    ).toMatchObject({ _tag: "ConnectionTransientError", reason: "remote-unavailable" });
  });
});
