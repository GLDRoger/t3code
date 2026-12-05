import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-session-test-" })));

const layerServerEnvironment = (environmentId: EnvironmentId) =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });

const layerSessionStore = (
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
  environmentId = EnvironmentId.make("test-environment"),
) =>
  SessionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerServerEnvironment(environmentId)),
    Layer.provide(layerServerConfig(overrides)),
  );

const relaySessionInput = {
  subject: "managed-relay-bootstrap",
  method: "dpop-access-token",
  proofKeyThumbprint: "relay-proof-key",
  ttl: Duration.hours(1),
  client: { label: "Relay desktop", deviceType: "desktop" },
} as const;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SessionStore.layer", (it) => {
  it.effect("stops returning the active grant at the credential deadline", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const client = yield* sessions.issue(relaySessionInput);
      yield* sessions.markConnected(client.sessionId);

      yield* TestClock.adjust(Duration.minutes(59));

      expect(Option.isSome(yield* sessions.getActive(client.sessionId))).toBe(true);
      yield* TestClock.adjust(Duration.minutes(1));

      // Still connected, but past its deadline: nothing served for it counts it as active.
      expect(Option.isNone(yield* sessions.getActive(client.sessionId))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerSessionStore(), TestClock.layer()))),
  );

  it.effect("closes a socket within a minute of a revocation written by another process", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const client = yield* sessions.issue({ ...relaySessionInput, ttl: Duration.days(30) });
      yield* sessions.markConnected(client.sessionId);
      const invalidated = yield* Deferred.make<void>();
      yield* sessions
        .awaitInvalidation(client.sessionId, relaySessionInput.proofKeyThumbprint)
        .pipe(
          Effect.andThen(Deferred.succeed(invalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      // What `t3 auth session revoke` does from its own process: the row, and no event here.
      yield* sql`UPDATE auth_sessions SET revoked_at = '2026-01-01T00:00:00.000Z'
        WHERE session_id = ${client.sessionId}`;
      yield* TestClock.adjust(Duration.seconds(59));
      expect(yield* Deferred.isDone(invalidated)).toBe(false);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Deferred.await(invalidated);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(layerSessionStore(), SqlitePersistence.layerMemory, TestClock.layer()),
      ),
    ),
  );

  it.effect("reads the active grant until the session is revoked", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore.SessionStore;
      const administrative = yield* sessions.issue({
        subject: "desktop-bootstrap",
        scopes: ["orchestration:read", "access:write"],
        client: { label: "Desktop fixture", deviceType: "desktop" },
      });
      const client = yield* sessions.issue({
        subject: "one-time-token",
        scopes: ["orchestration:read"],
        client: { label: "Mobile fixture", deviceType: "mobile" },
      });
      yield* sessions.markConnected(client.sessionId);
      expect(Option.getOrNull(yield* sessions.getActive(client.sessionId))).toEqual({
        sessionId: client.sessionId,
        subject: "one-time-token",
        method: client.method,
        scopes: ["orchestration:read"],
      });
      yield* sessions.revokeAllExcept(administrative.sessionId);
      expect(Option.isNone(yield* sessions.getActive(client.sessionId))).toBe(true);
    }).pipe(Effect.provide(layerSessionStore())),
  );
});
