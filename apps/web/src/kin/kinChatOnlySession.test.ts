import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../../test/environmentHttpTest";
import {
  __resetServerAuthBootstrapForTests,
  resolveInitialServerAuthGateState,
} from "../environments/primary";
import { PrimaryEnvironmentRequestError } from "../environments/primary/auth";
import { isChatOnlySession, signOutThisBrowser } from "./kinChatOnlySession";
import { isKinTeammateGate } from "./kinTeammateGate";

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const signedIn = (permissions: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  auth: AUTH,
  permissions,
  sessionMethod: "browser-session-cookie",
});

let session: AuthSessionState = { authenticated: false, auth: AUTH };
const disposers: Array<() => Promise<void>> = [];
const serveSession = async (
  extra: Omit<Parameters<typeof installEnvironmentHttpTest>[0], "session"> = {},
) => {
  const server = await installEnvironmentHttpTest({
    ...extra,
    session: () => Effect.succeed(session),
  });
  disposers.push(server.dispose);
  return server;
};

beforeEach(() => {
  vi.stubGlobal("window", { location: new URL("http://localhost/kin") });
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  __resetServerAuthBootstrapForTests();
  vi.unstubAllGlobals();
});

describe("a teammate's sign-in gate", () => {
  it("is chat-only for a teammate's session", async () => {
    await serveSession();
    session = signedIn(["kin:chat"]);
    await expect(resolveInitialServerAuthGateState()).resolves.toStrictEqual({
      status: "authenticated",
      chatOnly: true,
    });
    expect(isChatOnlySession()).toBe(true);
  });

  it("is never chat-only for an owner's session", async () => {
    await serveSession();
    session = signedIn(AuthStandardClientScopes);
    await expect(resolveInitialServerAuthGateState()).resolves.toStrictEqual({
      status: "authenticated",
    });
    expect(isChatOnlySession()).toBe(false);
  });

  it("stays chat-only on the route that holds it after this browser signs out", async () => {
    const server = await serveSession({ signOut: () => Effect.succeed({ revoked: true }) });
    session = signedIn(["kin:chat"]);
    const routeGate = await resolveInitialServerAuthGateState();

    await signOutThisBrowser();
    expect(server.calls.signOut).toBe(1);
    expect(isChatOnlySession()).toBe(false);
    expect(routeGate).toStrictEqual({ status: "authenticated", chatOnly: true });
    expect(isKinTeammateGate(routeGate)).toBe(true);

    session = { authenticated: false, auth: AUTH };
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "requires-auth",
    });
    expect(server.calls.session).toBe(2);
  });

  it("changes nothing when the server refuses to sign this browser out", async () => {
    const server = await serveSession();
    session = signedIn(["kin:chat"]);
    const routeGate = await resolveInitialServerAuthGateState();

    const failure = await signOutThisBrowser().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(PrimaryEnvironmentRequestError);
    expect(failure).toMatchObject({ operation: "sign-out" });
    expect(isChatOnlySession()).toBe(true);
    await expect(resolveInitialServerAuthGateState()).resolves.toBe(routeGate);
    expect(server.calls.session).toBe(1);
  });
});

describe("isKinTeammateGate", () => {
  it("reads the teammate mark on a gate and nothing else", async () => {
    await serveSession();
    session = signedIn(["kin:chat"]);
    expect(isKinTeammateGate(await resolveInitialServerAuthGateState())).toBe(true);
    __resetServerAuthBootstrapForTests();
    session = signedIn(AuthStandardClientScopes);
    expect(isKinTeammateGate(await resolveInitialServerAuthGateState())).toBe(false);
    expect(isKinTeammateGate({ status: "requires-auth", auth: AUTH })).toBe(false);
    expect(isKinTeammateGate(null)).toBe(false);
  });
});
