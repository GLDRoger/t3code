import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { installEnvironmentHttpTest } from "../../test/environmentHttpTest";
import {
  __resetServerAuthBootstrapForTests,
  resolveInitialServerAuthGateState,
} from "../environments/primary";
import { __setPrimaryHttpRunnerForTests } from "../lib/runtime";
import { enterKinSession, isChatOnlySession, signOutThisBrowser } from "./kinChatOnlySession";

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
) =>
  disposers.push(
    (await installEnvironmentHttpTest({ ...extra, session: () => Effect.succeed(session) }))
      .dispose,
  );

beforeEach(async () => {
  vi.stubGlobal("window", { location: new URL("http://localhost/kin") });
  await serveSession();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  __resetServerAuthBootstrapForTests();
  __setPrimaryHttpRunnerForTests();
  vi.unstubAllGlobals();
});

describe("a chat-only session", () => {
  it("is a teammate's: Kin chat and none of the coding app", async () => {
    session = signedIn(["kin:chat"]);
    expect(isChatOnlySession()).toBe(false);
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "authenticated",
    });
    enterKinSession();
    expect(isChatOnlySession()).toBe(true);
  });

  it("is never an owner's", async () => {
    session = signedIn(AuthStandardClientScopes);
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "authenticated",
    });
    enterKinSession();
    expect(isChatOnlySession()).toBe(false);
  });

  it("ends when this browser signs out, and the next load asks the server again", async () => {
    session = signedIn(["kin:chat"]);
    await resolveInitialServerAuthGateState();
    enterKinSession();
    expect(isChatOnlySession()).toBe(true);

    const signOut = vi.fn(() => Promise.resolve());
    __setPrimaryHttpRunnerForTests(signOut as never);
    await signOutThisBrowser();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(isChatOnlySession()).toBe(false);

    await serveSession();
    session = { authenticated: false, auth: AUTH };
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "requires-auth",
    });
    expect(isChatOnlySession()).toBe(false);
  });

  it("holds until the root route takes a sign-in a pairing link makes in the same tab", async () => {
    session = signedIn(["kin:chat"]);
    await resolveInitialServerAuthGateState();
    enterKinSession();

    session = signedIn(AuthStandardClientScopes);
    await serveSession({
      browserSession: () =>
        Effect.succeed({
          authenticated: true,
          scopes: [],
          sessionMethod: "browser-session-cookie",
          expiresAt: DateTime.makeUnsafe("2026-05-01T00:00:00.000Z"),
        }),
    });
    vi.stubGlobal("window", {
      location: new URL("http://localhost/kin#token=owner-link"),
      history: { state: null, replaceState: () => {} },
    });
    vi.stubGlobal("document", { title: "T3 Code" });
    await expect(resolveInitialServerAuthGateState()).resolves.toMatchObject({
      status: "authenticated",
    });
    expect(isChatOnlySession()).toBe(true);
    enterKinSession();
    expect(isChatOnlySession()).toBe(false);
  });
});
