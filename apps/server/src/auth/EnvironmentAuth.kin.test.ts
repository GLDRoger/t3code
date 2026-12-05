import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import { filesRequestSession } from "../kin/files/http.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const TEST_SERVER_PORT = 13_773;

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
        port: TEST_SERVER_PORT,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const layerEnvironmentAuth = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))(
  "EnvironmentAuth.layer",
  (it) => {
    it.effect("renews a startup-link DPoP session like a pairing link", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const exchange = (credential: string, proofKeyThumbprint?: string) =>
          serverAuth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            requestMetadata,
            proofKeyThumbprint ? { proofKeyThumbprint } : undefined,
          );
        const startup = () =>
          serverAuth
            .issueStartupPairingCredential()
            .pipe(Effect.map((pairing) => pairing.credential));
        const refused = (token: string) =>
          serverAuth
            .renewAccessToken(token, key.thumbprint, Effect.die("Refused before the proof."))
            .pipe(
              Effect.flip,
              Effect.map((error) => error._tag),
            );

        // A client without a device key keeps the bearer session it always got.
        const bearer = yield* exchange(yield* startup());
        expect(bearer.expires_in).toBe(30 * 24 * 60 * 60);
        expect(yield* refused(bearer.access_token)).toBe("ServerAuthInvalidCredentialError");
        const desktop = yield* exchange("desktop-bootstrap-token", key.thumbprint);
        expect(desktop.expires_in).toBe(60 * 60);
        expect(yield* refused(desktop.access_token)).toBe("ServerAuthInvalidCredentialError");

        const paired = yield* exchange(yield* startup(), key.thumbprint);
        expect(paired.expires_in).toBe(60 * 60);
        const { sessionId } = yield* sessions.verify(paired.access_token);
        yield* TestClock.adjust("2 hours");
        const renewed = yield* serverAuth.renewAccessToken(
          paired.access_token,
          key.thumbprint,
          Effect.void,
        );
        expect((yield* sessions.verify(renewed.access_token)).sessionId).toBe(sessionId);
        yield* TestClock.adjust("31 days");
        expect(yield* refused(renewed.access_token)).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            mode: "web",
            host: "192.168.1.50",
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
        ),
      ),
    );

    it.effect("lets a token connection download a Kin file with a media ticket on the link", () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const bearer = yield* serverAuth.issueSession();
        const media = yield* serverAuth.issueWebSocketTicket(
          { sessionId: bearer.sessionId },
          { use: "media" },
        );
        const rpc = yield* serverAuth.issueWebSocketTicket(
          { sessionId: bearer.sessionId },
          { use: "rpc" },
        );
        const host = "192.168.1.50:3773";
        const download = (ticket: string) =>
          filesRequestSession(
            serverAuth,
            HttpServerRequest.fromWeb(
              new Request(`http://${host}/api/kin/files/org-1/F-2?wsTicket=${ticket}`, {
                headers: { host },
              }),
            ),
          );
        expect((yield* download(Redacted.value(media.ticket))).sessionId).toBe(bearer.sessionId);
        expect((yield* Effect.flip(download(Redacted.value(rpc.ticket))))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
      }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
    );

    it.effect(
      "reads no session cookie from a cross-site request but a page load or a trusted app",
      () =>
        Effect.gen(function* () {
          const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const sessions = yield* SessionStore.SessionStore;
          const pairing = yield* serverAuth.issuePairingCredential();
          const exchanged = yield* serverAuth.createBrowserSession(
            pairing.credential,
            requestMetadata,
          );
          const bearer = yield* serverAuth.issueSession();
          const host = "192.168.1.50:3773";
          const cookie = `${sessions.cookieName}=${exchanged.sessionToken}`;
          const request = (headers: Record<string, string>) =>
            HttpServerRequest.fromWeb(
              new Request(`http://${host}/ws`, { headers: { host, cookie, ...headers } }),
            );
          const cross = (mode: string, dest: string, origin?: string) => ({
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": mode,
            "sec-fetch-dest": dest,
            ...(origin === undefined ? {} : { origin }),
          });
          for (const headers of [
            cross("navigate", "iframe"),
            cross("no-cors", "image"),
            cross("cors", "font", "null"),
            cross("no-cors", "track"),
            cross("no-cors", "video"),
            cross("cors", "empty", "https://elsewhere.example"),
          ]) {
            const refused = yield* Effect.flip(
              serverAuth.authenticateHttpRequest(request(headers)),
            );
            expect(refused._tag, JSON.stringify(headers)).toBe("ServerAuthMissingCredentialError");
            expect((yield* serverAuth.getSessionState(request(headers))).authenticated).toBe(false);
            // A bearer token beside the ignored cookie still counts.
            const withBearer = request({ ...headers, authorization: `Bearer ${bearer.token}` });
            expect((yield* serverAuth.authenticateHttpRequest(withBearer)).sessionId).toBe(
              bearer.sessionId,
            );
          }
          for (const headers of [
            {},
            cross("navigate", "document"),
            cross("cors", "empty", "t3code://app"),
            cross("websocket", "websocket", "t3code://app"),
            cross("cors", "empty", "http://localhost:5733"),
            { "sec-fetch-site": "same-origin", "sec-fetch-dest": "image" },
            {
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
            { origin: "http://192.168.1.50:3773", "sec-fetch-site": "same-origin" },
          ]) {
            expect(
              (yield* serverAuth.authenticateHttpRequest(request(headers))).method,
              JSON.stringify(headers),
            ).toBe("browser-session-cookie");
            expect(
              (yield* serverAuth.authenticateWebSocketUpgrade(request(headers), "media")).method,
            ).toBe("browser-session-cookie");
          }
        }).pipe(
          Effect.provide(
            layerEnvironmentAuth({
              mode: "web",
              host: "192.168.1.50",
              devUrl: new URL("http://localhost:5733"),
            }),
          ),
        ),
    );
  },
);
