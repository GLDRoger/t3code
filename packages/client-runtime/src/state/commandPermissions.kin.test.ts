import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthDiagnosticsReadScope,
  AuthKinChatScope,
  KIN_RPC_SCOPES,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { createCommandPermissions } from "./commandPermissions.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

const env = EnvironmentId.make("target");

const other = EnvironmentId.make("other");

const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});

const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);

const setup = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  registry.mount(sessions(env));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

describe("command permissions", () => {
  // Who may call a Kin method is Kin's rule (`KIN_RPC_ACCESS`), checked by kind on the host and in
  // `createKinRpcCommand`. The connection also needs that method's scope.
  it.effect.each(Object.entries(KIN_RPC_SCOPES))(
    "requires the destination grant for %s",
    ([method, scope]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* setup;
          const permissions = createCommandPermissions(runtime, method);
          const others = [
            AuthKinChatScope,
            AuthDiagnosticsReadScope,
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthSettingsWriteScope,
            AuthAccessWriteScope,
          ].filter((one) => one !== scope);
          registry.set(
            sessions(env),
            AsyncResult.success({ ...grant(false), scopes: others, permissions: others }),
          );
          expect(registry.get(permissions.permissionAtom(env))).toBe(false);
          expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
          registry.set(
            sessions(env),
            AsyncResult.success({ ...grant(false), scopes: [scope], permissions: [scope] }),
          );
          expect(registry.get(permissions.permissionAtom(env))).toBe(true);
          yield* permissions.authorize(registry, env);
          // The grant belongs to the destination: another environment's session doesn't carry it.
          registry.set(sessions(other), AsyncResult.success(grant(false)));
          expect(registry.get(permissions.permissionAtom(other))).toBe(false);
          expect((yield* permissions.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
            "EnvironmentAuthorizationError",
          );
        }),
      ),
  );
});
