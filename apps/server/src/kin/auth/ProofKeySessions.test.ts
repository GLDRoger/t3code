import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  AuthKinChatScope,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import { layerAuth } from "../../server.ts";
import * as CliAuth from "./EnvironmentAuthRuntime.ts";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Command } from "effect/cli";
import * as RepairPairing from "./repairPairing.ts";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import { makeDpopKey } from "../../auth/dpop.testkit.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { SessionHooks } from "./sessionHooks.ts";
import * as ProofKeySessions from "./ProofKeySessions.ts";

class AuthRoutes extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const configProvider = (enabled: boolean) =>
  Layer.succeed(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env: { KIN_ENABLED: String(enabled) } }),
  );

const makeLayer = (enabled: boolean, overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  layerAuth.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(configProvider(enabled)),
    Layer.provideMerge(Sqlite.layerConfig),
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, ...overrides })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-auth-keys-" }))),
    ),
  );
const layer = makeLayer(true);
const kinOffCli = <A, E, R>(runtime: Layer.Layer<A, E, R>) =>
  runtime.pipe(
    Layer.provide(
      Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-auth-cli-off-" })),
    Layer.orDie,
  );
const metadata = { deviceType: "mobile" } as const;

const recordRepair = (thumbprint: string, linkId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_auth_key_repairs (thumbprint, pairing_link_id, created_at) VALUES (${thumbprint}, ${linkId}, 0)`;
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Kin proof key sessions", (it) => {
  it.effect("rejects invalid repair thumbprints before issuing a pairing link", () =>
    Effect.gen(function* () {
      const command = Command.make("repair", RepairPairing.flags).pipe(
        Command.withHandler(() => Effect.void),
      );
      for (const [thumbprint, valid] of [
        ["A".repeat(43), true],
        ["A".repeat(42), false],
        ["A".repeat(44), false],
        ["A".repeat(42) + "B", false],
        ["A".repeat(42) + "=", false],
        ["+".repeat(43), false],
      ] as const) {
        const exit = yield* Command.runWith(command, { version: "0" })([
          "--repair-proof-key",
          thumbprint,
        ]).pipe(Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(valid);
      }
    }),
  );

  it.effect(
    "records the configured reusable dev session as paired during server auth setup",
    () => {
      const token = "reusable-dev-auth-token-that-is-long-enough";
      return Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const session = yield* sessions.verify(token);
        const sql = yield* SqlClient.SqlClient;
        const paired = yield* sql<{ via: string; pairing_link_id: string | null }>`
        SELECT via, pairing_link_id FROM kin_auth_paired_sessions WHERE session_id = ${session.sessionId}
      `;
        expect(paired).toEqual([{ via: "reusable-dev-token", pairing_link_id: null }]);
      }).pipe(
        Effect.provide(
          makeLayer(true, {
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make(token),
          }),
        ),
      );
    },
  );

  it.effect.each([
    { enabled: true, label: "teammate web", scopes: [AuthKinChatScope], cookie: true },
    { enabled: true, label: "teammate phone", scopes: [AuthKinChatScope], cookie: false },
    { enabled: true, label: "full owner", scopes: AuthStandardClientScopes, cookie: true },
    { enabled: true, label: "scoped T3 client", scopes: ["orchestration:read"], cookie: false },
    { enabled: false, label: "full T3 client", scopes: AuthStandardClientScopes, cookie: true },
    { enabled: false, label: "retained chat grant", scopes: [AuthKinChatScope], cookie: false },
  ] as const)(
    "signs out only the caller through the served auth routes ($label)",
    ({ enabled, scopes, cookie }) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const caller = yield* sessions.issue({
          scopes,
          method: cookie ? "browser-session-cookie" : "bearer-access-token",
          subject: scopes[0] === AuthKinChatScope ? "kin-member" : "paired-client",
        });
        const other = yield* auth.issueSession();
        const services = yield* Effect.context<
          EnvironmentAuth.EnvironmentAuth | SessionStore.SessionStore | Digest.Digest
        >();
        const routes = HttpApiBuilder.layer(AuthRoutes).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
          Layer.provideMerge(Layer.succeedContext(services)),
          Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
          Layer.provide(configProvider(enabled)),
          Layer.provide(HttpServer.layerServices),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const headers = cookie
          ? { cookie: `${sessions.cookieName}=${caller.token}` }
          : { authorization: `Bearer ${caller.token}` };
        const post = (path: string) =>
          handler(
            new Request(`http://avalon.example${path}`, {
              method: "POST",
              headers: { ...headers, "content-type": "application/json" },
              body: JSON.stringify({ sessionId: other.sessionId }),
            }),
          );

        const revokeOther = !scopes.some((scope) => scope === AuthAccessWriteScope)
          ? yield* Effect.promise(() => post("/api/auth/clients/revoke"))
          : undefined;
        if (revokeOther) {
          expect(revokeOther.status).toBe(403);
          expect(yield* Effect.promise(() => revokeOther.json())).toMatchObject({
            code: "insufficient_scope",
            requiredScope: "access:write",
          });
        }

        const response = yield* Effect.promise(() => post("/api/auth/sign-out"));
        if (revokeOther && !(enabled && scopes[0] === AuthKinChatScope)) {
          expect(response.status).toBe(500);
          expect(response.headers.getSetCookie()).toEqual([]);
          expect(yield* Effect.promise(() => response.json())).toMatchObject({
            code: "internal_error",
            reason: "client_session_revoke_failed",
            detail: expect.stringContaining("access:write"),
          });
          expect((yield* sessions.verify(caller.token)).sessionId).toBe(caller.sessionId);
          expect((yield* sessions.verify(other.token)).sessionId).toBe(other.sessionId);
          return;
        }
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual({ revoked: true });
        const expired = response.headers.getSetCookie();
        expect(sessions.legacyCookieName).toBeDefined();
        expect(expired.map((value) => value.split("=", 1)[0])).toEqual([
          sessions.cookieName,
          sessions.legacyCookieName,
        ]);
        for (const value of expired) expect(value).toMatch(/=;.*Max-Age=0/);
        expect(yield* sessions.verify(caller.token).pipe(Effect.flip)).toMatchObject({
          _tag: "SessionTokenRevokedError",
        });
        expect((yield* sessions.verify(other.token)).sessionId).toBe(other.sessionId);
      }).pipe(Effect.scoped, Effect.provide(makeLayer(enabled, { mode: "web", host: "0.0.0.0" }))),
  );

  it.effect.each([true, false])(
    "enforces browser origins on HTTP and socket authentication (Kin %s)",
    (enabled) => {
      const devToken = "reusable-dev-auth-token-that-is-long-enough";
      const app = "http://avalon.example:3773";
      const dev = "http://localhost:5173";
      return Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const browser = yield* sessions.issue({ method: "browser-session-cookie" });
        const devBrowser = yield* auth.createBrowserSession(devToken, metadata);
        const bearer = yield* auth.issueSession();
        const key = makeDpopKey();
        const dpop = yield* sessions.issue({
          method: "dpop-access-token",
          proofKeyThumbprint: key.thumbprint,
        });
        const request = (path: string, headers: Record<string, string>) =>
          HttpServerRequest.fromWeb(
            new Request(`${app}${path}`, {
              headers: { host: new URL(app).host, ...headers },
            }),
          );
        const otherPort = { origin: "http://avalon.example:8080", "sec-fetch-site": "same-site" };
        const otherSite = { origin: "http://other.example", "sec-fetch-site": "cross-site" };
        const check = Effect.fnUntraced(function* (
          headers: Record<string, string>,
          accepted: boolean,
        ) {
          const operations = [
            auth.authenticateHttpRequest(request("/api/auth/session", headers)),
            auth.authenticateWebSocketUpgrade(request("/ws", headers), "rpc"),
          ];
          for (const operation of operations) {
            expect(Exit.isSuccess(yield* Effect.exit(operation))).toBe(accepted);
          }
        });
        for (const cookie of [
          `${sessions.cookieName}=${browser.token}`,
          `${devBrowser.cookieName}=${devToken}`,
        ]) {
          yield* check({ cookie, origin: app }, true);
          yield* check({ cookie, ...otherPort }, false);
          yield* check({ cookie, ...otherSite }, false);
          yield* check({ cookie, ...otherSite, origin: dev }, true);
          yield* check({ cookie, ...otherSite, authorization: `Bearer ${bearer.token}` }, true);
        }
        yield* check({ ...otherPort, authorization: `Bearer ${bearer.token}` }, true);

        const path = "/api/auth/session";
        const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const authenticated = yield* auth.authenticateHttpRequest(
          request(path, {
            ...otherSite,
            cookie: `${sessions.cookieName}=${browser.token}`,
            authorization: `DPoP ${dpop.token}`,
            dpop: key.sign({ method: "GET", url: `${app}${path}`, token: dpop.token, iat }),
          }),
        );
        expect(authenticated.sessionId).toBe(dpop.sessionId);
        const { ticket } = yield* auth.issueWebSocketTicket(authenticated);
        const token = Redacted.value(ticket);
        const socket = yield* auth.authenticateWebSocketUpgrade(
          request(`/ws?wsTicket=${token}`, {
            ...otherSite,
            dpop: key.sign({ method: "GET", url: `${app}/ws`, token, iat }),
          }),
          "rpc",
        );
        expect(socket.sessionId).toBe(dpop.sessionId);
      }).pipe(
        Effect.provide(
          makeLayer(enabled, {
            mode: "web",
            host: "0.0.0.0",
            devUrl: new URL(dev),
            devAuthToken: Redacted.make(devToken),
          }),
        ),
      );
    },
  );

  it.effect("enabled store initialization failure cannot select allow-all hooks", () =>
    Effect.gen(function* () {
      const brokenSql = Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE kin_orgs (bad_schema TEXT)`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerMemory));
      const exit = yield* Effect.gen(function* () {
        yield* (yield* SessionHooks).checkExchange("device", { method: "one-time-token" });
      }).pipe(
        Effect.provide(
          ProofKeySessions.layer.pipe(
            Layer.provide(brokenSql),
            Layer.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { KIN_ENABLED: "true" } }),
              ),
            ),
          ),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  // `cli` is Kin's host CLI runtime; `t3` is T3's, which `t3 thread` and `t3 feedback` take.
  it.effect.each(["server", "cli", "t3"] as const)(
    "Kin disabled %s neither migrates nor blocks revoked keys",
    (runtime) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const exchange = () =>
          auth.createPairingLink({ proofKeyThumbprint: "device" }).pipe(
            Effect.flatMap((link) =>
              auth.exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
                proofKeyThumbprint: "device",
              }),
            ),
          );
        expect(
          Exit.isFailure(
            yield* RepairPairing.create(auth, { repairProofKey: Option.some("device") }, {}).pipe(
              Effect.exit,
            ),
          ),
        ).toBe(true);
        expect(yield* auth.listPairingLinks()).toEqual([]);
        const first = yield* exchange();
        yield* sessions.revoke((yield* sessions.verify(first.access_token)).sessionId);
        yield* exchange();
        expect(yield* sql`SELECT name FROM sqlite_master WHERE name GLOB 'kin_*'`).toEqual([]);
      }).pipe((test) =>
        runtime === "server"
          ? Effect.provide(test, makeLayer(false))
          : runtime === "cli"
            ? Effect.provide(test, kinOffCli(CliAuth.layerRuntime))
            : Effect.provide(test, kinOffCli(EnvironmentAuth.layerRuntime)),
      ),
  );

  // `t3 thread` and `t3 feedback` take T3's runtime; Kin's other host CLIs take Kin's.
  it.effect.each(["kin", "t3"] as const)(
    "Kin-off CLI revoke through the %s runtime blocks exchanges on a Kin-on server sharing its database",
    (runtime) =>
      Effect.gen(function* () {
        const server = yield* Layer.build(
          layerAuth.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { KIN_ENABLED: "true" } }),
              ),
            ),
          ),
        );
        const auth = Context.get(server, EnvironmentAuth.EnvironmentAuth);
        const sessions = Context.get(server, SessionStore.SessionStore);
        const first = yield* sessions.issue({ proofKeyThumbprint: "device" });
        const sql = Context.get(server, SqlClient.SqlClient);
        yield* sql`DROP TABLE kin_sql_migrations`;
        const cli = yield* Layer.build(
          (runtime === "kin" ? CliAuth.layerRuntime : EnvironmentAuth.layerRuntime).pipe(
            Layer.provide(
              Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
        );
        yield* Context.get(cli, EnvironmentAuth.EnvironmentAuth).revokeSession(first.sessionId);
        expect(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'kin_sql_migrations'`,
        ).toEqual([]);
        const link = yield* auth.createPairingLink({ proofKeyThumbprint: "device" });
        expect(
          (yield* auth
            .exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
              proofKeyThumbprint: "device",
            })
            .pipe(Effect.flip))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.scoped,
        Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-auth-cli-" })),
      ),
  );

  it.effect.each([
    "other-devices",
    "other-devices-live",
    "other-key",
    "other-key-expired",
    "expired-revocation",
    "expired-revocation-live-sibling",
    "individual",
    "individual-connected-expired",
    "individual-connected-expired-original",
    "individual-connected-expired-alone",
    "same-key-caller",
    "same-key-caller-connected-expired",
    "same-key-caller-expired",
    "other-key-caller",
    "insert-race",
  ] as const)("%s", (action) =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const exchange = () =>
        auth.createPairingLink({ subject: "one-time-token", proofKeyThumbprint: "device" }).pipe(
          Effect.flatMap((link) =>
            auth.exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
              proofKeyThumbprint: "device",
            }),
          ),
        );
      const first = yield* exchange();
      const original = yield* sessions.verify(first.access_token);
      if (action === "other-key" || action === "other-key-expired") {
        const other = yield* sessions.issue({
          proofKeyThumbprint: "other",
          ttl: Duration.hours(1),
        });
        let caller = original;
        if (action === "other-key-expired") {
          yield* TestClock.adjust(Duration.minutes(61));
          caller = yield* sessions.verify((yield* exchange()).access_token);
        }
        yield* auth.revokeOtherClientSessions(caller.sessionId);
        const link = yield* auth.createPairingLink({ proofKeyThumbprint: "other" });
        expect(
          (yield* auth
            .exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
              proofKeyThumbprint: "other",
            })
            .pipe(Effect.flip))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
        expect(Exit.isFailure(yield* sessions.verify(other.token).pipe(Effect.exit))).toBe(true);
        yield* exchange();
        expect((yield* sessions.verify((yield* exchange()).access_token)).proofKeyThumbprint).toBe(
          "device",
        );
      } else if (action === "other-devices" || action === "other-devices-live") {
        if (action === "other-devices") yield* TestClock.adjust(Duration.minutes(61));
        const current = yield* sessions.verify((yield* exchange()).access_token);
        yield* auth.revokeOtherClientSessions(current.sessionId);
        expect((yield* sessions.verify((yield* exchange()).access_token)).proofKeyThumbprint).toBe(
          "device",
        );
      } else if (action === "expired-revocation") {
        // A pairing link's session renews, so it lapses only once its renewal window has passed.
        yield* TestClock.adjust(Duration.sum(Duration.days(30), Duration.minutes(1)));
        yield* sessions.revoke(original.sessionId);
        yield* exchange();
      } else if (
        action === "expired-revocation-live-sibling" ||
        action === "individual-connected-expired-original" ||
        action === "individual-connected-expired-alone"
      ) {
        if (action !== "expired-revocation-live-sibling")
          yield* sessions.markConnected(original.sessionId);
        yield* TestClock.adjust(Duration.minutes(61));
        if (action !== "individual-connected-expired-alone") yield* exchange();
        yield* sessions.revoke(original.sessionId);
        const link = yield* auth.createPairingLink({
          subject: "cloud-connect",
          proofKeyThumbprint: "device",
        });
        expect(
          (yield* auth
            .exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
              proofKeyThumbprint: "device",
            })
            .pipe(Effect.flip))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      } else if (action.startsWith("same-key-caller") || action === "other-key-caller") {
        if (action === "same-key-caller-connected-expired")
          yield* sessions.markConnected(original.sessionId);
        if (action.endsWith("expired")) yield* TestClock.adjust(Duration.minutes(61));
        const callerToken =
          action === "other-key-caller"
            ? (yield* sessions.issue({ proofKeyThumbprint: "desktop" })).token
            : (yield* exchange()).access_token;
        const caller = yield* sessions.verify(callerToken);
        expect(yield* auth.revokeClientSession(caller.sessionId, original.sessionId)).toBe(true);
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT revoked_at FROM auth_sessions WHERE session_id = ${original.sessionId}`,
        ).toEqual([{ revoked_at: expect.any(String) }]);
        const link = yield* auth.createPairingLink({
          subject: "cloud-connect",
          proofKeyThumbprint: "device",
        });
        const mint = yield* auth
          .exchangeBootstrapCredentialForAccessToken(link.credential, undefined, metadata, {
            proofKeyThumbprint: "device",
          })
          .pipe(Effect.exit);
        expect(Exit.isSuccess(mint)).toBe(action !== "other-key-caller");
        if (action !== "other-key-caller")
          expect((yield* sessions.verify(callerToken)).sessionId).toBe(caller.sessionId);
      } else if (action === "individual") {
        const sibling = yield* exchange();
        yield* sessions.revoke(original.sessionId);
        expect(Exit.isFailure(yield* sessions.verify(sibling.access_token).pipe(Effect.exit))).toBe(
          true,
        );
      } else if (action === "individual-connected-expired") {
        yield* sessions.markConnected(original.sessionId);
        yield* TestClock.adjust(Duration.minutes(61));
        const renewed = yield* sessions.verify((yield* exchange()).access_token);
        const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* sessions.revoke(renewed.sessionId);
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT revoked_at FROM auth_sessions WHERE session_id = ${original.sessionId}`,
        ).toEqual([{ revoked_at: expect.any(String) }]);
        expect([yield* Queue.take(changes), yield* Queue.take(changes)]).toEqual(
          expect.arrayContaining([
            { type: "clientRemoved", sessionId: original.sessionId },
            { type: "clientRemoved", sessionId: renewed.sessionId },
          ]),
        );
        expect(
          (yield* sessions.listActive()).some(
            (session) => session.sessionId === original.sessionId,
          ),
        ).toBe(false);
      } else {
        yield* (yield* SessionHooks).checkExchange("device", { method: "one-time-token" });
        yield* sessions.revoke(original.sessionId);
        const control = yield* sessions.issue();
        const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );
        const late = yield* sessions.issue({ proofKeyThumbprint: "device" }).pipe(Effect.flip);
        expect(late._tag).toBe("SessionCredentialIssueError");
        if (late._tag !== "SessionCredentialIssueError") return yield* Effect.die(late);
        yield* sessions.markConnected(control.sessionId);
        expect((yield* Queue.take(changes)).type).toBe("clientUpserted");
        expect(yield* Queue.take(changes)).toEqual({
          type: "clientRemoved",
          sessionId: late.sessionId,
        });
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT revoked_at FROM auth_sessions WHERE session_id = ${late.sessionId}`,
        ).toEqual([{ revoked_at: expect.any(String) }]);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each([
    "wrong-link",
    "spent",
    "bulk-after-repair",
    "issued-before-revoke",
    "issued-before-revoke-at-expiry",
    "issued-before-bulk",
  ] as const)("repair guard: %s", (guard) =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const hooks = yield* SessionHooks.pipe(
        Effect.provide(
          ProofKeySessions.layer.pipe(
            Layer.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { KIN_ENABLED: "true" } }),
              ),
            ),
          ),
        ),
      );
      const bulkFromDesktop = sessions
        .issue({ proofKeyThumbprint: "desktop" })
        .pipe(Effect.flatMap((desktop) => sessions.revokeAllExcept(desktop.sessionId)));
      const first = yield* sessions.issue({ proofKeyThumbprint: "device", ttl: Duration.hours(1) });
      const issuedBefore = guard.startsWith("issued-before");
      if (issuedBefore) yield* hooks.recordRepair("device", "A");
      if (guard === "issued-before-revoke-at-expiry") yield* TestClock.adjust(Duration.hours(1));
      if (guard === "issued-before-bulk") yield* bulkFromDesktop;
      else yield* sessions.revoke(first.sessionId);
      if (!issuedBefore) yield* hooks.recordRepair("device", "A");
      const grant = { method: "one-time-token", proofKeyThumbprint: "device", pairingLinkId: "A" };
      if (guard === "spent") {
        expect(yield* hooks.checkExchange("device", grant)).toBe(true);
        const next = yield* sessions.issue({ proofKeyThumbprint: "device" });
        yield* sessions.revoke(next.sessionId);
      } else if (guard === "bulk-after-repair") {
        expect(yield* hooks.checkExchange("device", grant)).toBe(true);
        yield* bulkFromDesktop;
      }
      expect(
        yield* hooks.checkExchange("device", {
          ...grant,
          pairingLinkId: guard === "wrong-link" ? "B" : "A",
        }),
      ).toBe(false);
      if (guard === "wrong-link")
        expect(
          yield* sql`SELECT consumed_at FROM kin_auth_key_repairs WHERE pairing_link_id = 'A'`,
        ).toEqual([{ consumed_at: null }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "failed revocation rolls back without publishing removals or disconnecting clients",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const first = yield* sessions.issue({ proofKeyThumbprint: "device" });
        const sibling = yield* sessions.issue({ proofKeyThumbprint: "device" });
        yield* sessions.markConnected(first.sessionId);
        const changes = yield* Queue.unbounded<SessionStore.SessionCredentialChange>();
        yield* sessions.streamChanges.pipe(
          Stream.runForEach((change) => Queue.offer(changes, change)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* sql`CREATE TABLE reject_revoke_ids (session_id TEXT)`;
        yield* sql`INSERT INTO reject_revoke_ids VALUES (${sibling.sessionId})`;
        yield* sql`CREATE TRIGGER reject_revoke BEFORE UPDATE ON auth_sessions WHEN NEW.session_id IN (SELECT session_id FROM reject_revoke_ids) BEGIN SELECT RAISE(ABORT, 'cannot revoke'); END`;
        expect(Exit.isFailure(yield* sessions.revoke(first.sessionId).pipe(Effect.exit))).toBe(
          true,
        );
        expect(yield* Queue.size(changes)).toBe(0);
        expect(
          (yield* sessions.listActive()).find((session) => session.sessionId === first.sessionId)
            ?.connected,
        ).toBe(true);
        expect((yield* sessions.verify(first.token)).sessionId).toBe(first.sessionId);
        yield* sql`DROP TRIGGER reject_revoke`;
        yield* sessions.revoke(first.sessionId);
        const removed = [yield* Queue.take(changes), yield* Queue.take(changes)];
        expect(removed).toEqual(
          expect.arrayContaining([
            { type: "clientRemoved", sessionId: first.sessionId },
            { type: "clientRemoved", sessionId: sibling.sessionId },
          ]),
        );

        // Replacement and proof-key revoke run the plain store inside Kin's own write, so a
        // failure later in that write must take back what the store would have announced.
        const phone = yield* sessions.issue({ proofKeyThumbprint: "phone" });
        const linked = yield* sessions.issue({ proofKeyThumbprint: "linked" });
        yield* sessions.markConnected(phone.sessionId);
        for (let i = 0; i < 3; i++)
          expect((yield* Queue.take(changes)).type).toBe("clientUpserted");
        yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES ('org', 'Org', '')`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
          VALUES ('asha', 'org', 'asha', 'Asha', '', 'member')`;
        yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at, parent_session_id)
          VALUES (${phone.sessionId}, 'org', 'asha', 0, NULL), (${linked.sessionId}, 'org', 'asha', 0, ${phone.sessionId})`;
        yield* sql`DELETE FROM reject_revoke_ids`;
        yield* sql`INSERT INTO reject_revoke_ids VALUES (${linked.sessionId})`;
        yield* sql`CREATE TRIGGER reject_revoke BEFORE UPDATE ON auth_sessions WHEN NEW.session_id IN (SELECT session_id FROM reject_revoke_ids) BEGIN SELECT RAISE(ABORT, 'cannot revoke'); END`;
        expect(
          Exit.isFailure(
            yield* sessions
              .issue({ proofKeyThumbprint: "phone", replaceSessionId: phone.sessionId })
              .pipe(Effect.exit),
          ),
        ).toBe(true);
        expect(Exit.isFailure(yield* sessions.revokeByProofKey("phone").pipe(Effect.exit))).toBe(
          true,
        );
        expect(yield* Queue.size(changes)).toBe(0);
        expect(
          (yield* sessions.listActive()).find((session) => session.sessionId === phone.sessionId)
            ?.connected,
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "finds a renewed revoked device without revoking another device or mapping unbound sessions",
    () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const sql = yield* SqlClient.SqlClient;
        const original = yield* sessions.issue({
          proofKeyThumbprint: "device",
          ttl: Duration.hours(1),
        });
        const other = yield* sessions.issue({
          proofKeyThumbprint: "other",
          ttl: Duration.hours(2),
        });
        const unbound = yield* sessions.issue();
        yield* TestClock.adjust(Duration.minutes(59));
        const renewed = yield* sessions.issue({ proofKeyThumbprint: "device" });
        yield* TestClock.adjust(Duration.minutes(2));
        yield* sessions.revoke(renewed.sessionId);
        const revoked = (proofKey: string) =>
          sql`SELECT ${ProofKeySessions.proofKeyRevoked(sql, proofKey)} AS revoked`;
        expect(yield* revoked("device")).toEqual([{ revoked: 1 }]);
        expect(yield* revoked("other")).toEqual([{ revoked: 0 }]);
        expect(
          yield* sql`SELECT * FROM kin_auth_session_keys WHERE session_id = ${unbound.sessionId}`,
        ).toEqual([]);
        expect(
          yield* sql`SELECT revoked_at FROM auth_sessions WHERE session_id = ${original.sessionId}`,
        ).toEqual([{ revoked_at: null }]);
        expect((yield* sessions.verify(other.token)).sessionId).toBe(other.sessionId);
        yield* sql`CREATE TRIGGER reject_key_mapping BEFORE INSERT ON kin_auth_session_keys
        BEGIN SELECT RAISE(ABORT, 'mapping unavailable'); END`;
        expect(
          (yield* sessions.issue({ proofKeyThumbprint: "failed-mapping" }).pipe(Effect.flip))._tag,
        ).toBe("SessionCredentialIssueError");
        expect(
          yield* sql`SELECT * FROM auth_sessions WHERE session_id NOT IN (SELECT session_id FROM kin_auth_session_keys) AND session_id != ${unbound.sessionId}`,
        ).toEqual([]);
        yield* sql`DROP TRIGGER reject_key_mapping`;
        yield* sql`CREATE TRIGGER reject_session BEFORE INSERT ON auth_sessions
        BEGIN SELECT RAISE(ABORT, 'session unavailable'); END`;
        expect(
          (yield* sessions.issue({ proofKeyThumbprint: "orphan" }).pipe(Effect.flip))._tag,
        ).toBe("SessionCredentialIssueError");
        expect(
          yield* sql`SELECT m.proof_key_thumbprint FROM kin_auth_session_keys m
        LEFT JOIN auth_sessions s ON s.session_id = m.session_id WHERE s.session_id IS NULL`,
        ).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["individual", "bulk-expired"] as const)(
    "blocks fresh cloud mints after %s revoke until an owner uses a bound repair pairing",
    (revocation) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const mint = (subject = "cloud-connect", bound = "device") =>
          Effect.gen(function* () {
            const link = yield* auth.createPairingLink({
              subject: subject === "repair" ? "one-time-token" : subject,
              proofKeyThumbprint: bound,
            });
            if (subject === "repair") yield* recordRepair(bound, link.id);
            return link;
          });
        const exchange = (credential: string, thumbprint = "device") =>
          auth.exchangeBootstrapCredentialForAccessToken(credential, undefined, metadata, {
            proofKeyThumbprint: thumbprint,
          });
        const first = yield* exchange((yield* mint()).credential);
        const issued = yield* sessions.verify(first.access_token);
        if (revocation === "individual") yield* sessions.revoke(issued.sessionId);
        else {
          yield* TestClock.adjust(Duration.minutes(61));
          const desktop = yield* exchange(
            (yield* mint("cloud-connect", "desktop")).credential,
            "desktop",
          );
          const caller = yield* exchange(
            (yield* mint("cloud-connect", "desktop")).credential,
            "desktop",
          );
          yield* auth.revokeOtherClientSessions(
            (yield* sessions.verify(caller.access_token)).sessionId,
          );
          expect(
            Exit.isFailure(yield* sessions.verify(desktop.access_token).pipe(Effect.exit)),
          ).toBe(true);
          yield* exchange((yield* mint("cloud-connect", "desktop")).credential, "desktop");
        }
        const denied = yield* exchange((yield* mint()).credential).pipe(Effect.exit);
        expect(Exit.isFailure(denied)).toBe(true);
        const unboundRepair = yield* auth.createPairingLink({ subject: "one-time-token" });
        yield* recordRepair("device", unboundRepair.id);
        expect((yield* exchange(unboundRepair.credential).pipe(Effect.flip))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        const other = yield* exchange((yield* mint("cloud-connect", "other")).credential, "other");
        expect((yield* sessions.verify(other.access_token)).proofKeyThumbprint).toBe("other");
        const repair = yield* mint("repair");
        expect(Exit.isFailure(yield* exchange(repair.credential, "other").pipe(Effect.exit))).toBe(
          true,
        );
        const sql = yield* SqlClient.SqlClient;
        const wrongLink = yield* mint("one-time-token");
        expect((yield* exchange(wrongLink.credential).pipe(Effect.flip))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        expect(
          yield* sql`SELECT consumed_at FROM kin_auth_key_repairs WHERE pairing_link_id = ${repair.id}`,
        ).toEqual([{ consumed_at: null }]);
        const repaired = yield* exchange(repair.credential);
        expect((yield* sessions.verify(repaired.access_token)).subject).toBe("one-time-token");
        expect(Exit.isFailure(yield* exchange(repair.credential).pipe(Effect.exit))).toBe(true);
        expect(
          yield* sql`SELECT thumbprint, pairing_link_id, typeof(created_at) AS created_type, typeof(consumed_at) AS consumed_type FROM kin_auth_key_repairs WHERE pairing_link_id = ${repair.id}`,
        ).toEqual([
          {
            thumbprint: "device",
            pairing_link_id: repair.id,
            created_type: "integer",
            consumed_type: "integer",
          },
        ]);
        expect((yield* sessions.verify(repaired.access_token)).proofKeyThumbprint).toBe("device");
        yield* exchange((yield* mint()).credential);
        yield* sessions.revoke((yield* sessions.verify(repaired.access_token)).sessionId);
        // A spent repair cannot acknowledge a subsequent revocation, even without grant replay protection.
        const retryHooks = yield* SessionHooks.pipe(
          Effect.provide(
            ProofKeySessions.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  ConfigProvider.ConfigProvider,
                  ConfigProvider.fromEnv({ env: { KIN_ENABLED: "true" } }),
                ),
              ),
            ),
          ),
        );
        expect(
          yield* retryHooks.checkExchange("device", {
            method: "one-time-token",
            proofKeyThumbprint: "device",
            pairingLinkId: repair.id,
          }),
        ).toBe(false);
        expect((yield* exchange((yield* mint()).credential).pipe(Effect.flip))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
      }).pipe(Effect.provide(layer)),
  );
});
