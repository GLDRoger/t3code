import { describe, expect, it } from "@effect/vitest";

import { EnvironmentId } from "@t3tools/contracts";

import * as Deferred from "effect/Deferred";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as Option from "effect/Option";

import * as Stream from "effect/Stream";

import * as SubscriptionRef from "effect/SubscriptionRef";

import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";

import * as EnvironmentRegistry from "../connection/registry.ts";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";

import type * as RpcSession from "../rpc/session.ts";

import type { QueryPersistence } from "./queryPersistence.ts";

import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  type QueryAnswerHandler,
} from "./runtime.ts";

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});

const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;

function queryConnectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
    ...overrides,
  };
}

const makeEnvironmentQueryHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  {
    refreshTrigger,
    idleTtlMs,
    persistence,
    initialState,
    rpcSession,
    isFinal,
    onAnswer,
    keepAcrossSessions,
  }: {
    readonly keepAcrossSessions?: boolean;
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly onAnswer?: QueryAnswerHandler<undefined, A>;
    readonly isFinal?: (value: A) => boolean;
    readonly idleTtlMs?: number;
    readonly persistence?: QueryPersistence<A>;
    readonly initialState?: SupervisorConnectionState;
    readonly rpcSession?: RpcSession.RpcSession;
  } = {},
) {
  const supervisorState = yield* SubscriptionRef.make(initialState ?? queryConnectionState());
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some(rpcSession ?? QUERY_RPC_SESSION),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const makeSupervisor = Effect.fn("TestEnvironmentQuery.makeSupervisor")(function* () {
    return EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: QUERY_ENVIRONMENT,
      state: supervisorState,
      session: supervisorSession,
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  });
  let supervisor = yield* makeSupervisor();
  /** The registry forgets the environment and installs a new supervisor, as a re-pairing does. */
  const replaceSupervisor = Effect.fn("TestEnvironmentQuery.replaceSupervisor")(function* () {
    supervisor = yield* makeSupervisor();
    yield* SubscriptionRef.update(streamGeneration, (generation) => generation + 1);
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.environment-query",
    staleTimeMs: 60_000,
    ...(persistence === undefined ? {} : { persistence }),
    execute: () => execute,
    ...(refreshTrigger === undefined ? {} : { refreshTrigger: () => refreshTrigger }),
    ...(idleTtlMs === undefined ? {} : { idleTtlMs }),
    ...(isFinal === undefined ? {} : { isFinal }),
    ...(onAnswer === undefined ? {} : { onAnswer }),
    ...(keepAcrossSessions === undefined ? {} : { keepAcrossSessions }),
  });

  return {
    runtime,
    family,
    atom: family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined }),
    supervisorSession,
    supervisorState,
    streamGeneration,
    replaceSupervisor,
  };
});

/**
 * `getResult` resumes from inside the query's listener, so it only unsubscribes
 * once the reader yields.
 */
const readEnvironmentQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const mountEnvironmentQuery = Effect.fn("TestEnvironmentQuery.mount")(function* <A>(
  atom: Atom.Atom<A>,
) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  return registry;
});

describe("environment query lifecycle", () => {
  it.effect(
    "a query kept across sessions reads again on a reconnect only when a read is owed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let executions = 0;
          const trigger = Atom.make(0).pipe(Atom.keepAlive);
          const harness = yield* makeEnvironmentQueryHarness(
            Effect.sync(() => (executions += 1)),
            { refreshTrigger: trigger, keepAcrossSessions: true },
          );
          const registry = yield* mountEnvironmentQuery(harness.atom);
          const read = readEnvironmentQuery(registry, harness.atom);
          const reconnect = (generation: number) =>
            Effect.gen(function* () {
              yield* SubscriptionRef.set(
                harness.supervisorState,
                queryConnectionState({ phase: "connecting", stage: "opening" }),
              );
              yield* Effect.yieldNow;
              yield* SubscriptionRef.set(
                harness.supervisorSession,
                Option.some({ ...QUERY_RPC_SESSION }),
              );
              yield* SubscriptionRef.set(
                harness.supervisorState,
                queryConnectionState({ generation }),
              );
              yield* Effect.yieldNow;
            });

          expect(yield* read).toBe(1);
          yield* reconnect(2);
          expect(yield* read).toBe(1);
          expect(executions).toBe(1);

          // The trigger moves while the connection is down: the read waits for the next session.
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ phase: "connecting", stage: "opening" }),
          );
          yield* Effect.yieldNow;
          registry.set(trigger, 1);
          yield* Effect.yieldNow;
          expect(executions).toBe(1);
          yield* SubscriptionRef.set(
            harness.supervisorSession,
            Option.some({ ...QUERY_RPC_SESSION }),
          );
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ generation: 3 }),
          );
          expect(yield* read).toBe(2);
        }),
      ),
  );

  it.effect(
    "a query kept across sessions holds nothing from before the registry installed a new supervisor",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let executions = 0;
          const gate = yield* Deferred.make<void>();
          const trigger = Atom.make(0).pipe(Atom.keepAlive);
          const harness = yield* makeEnvironmentQueryHarness(
            Effect.suspend(() => {
              executions += 1;
              return executions === 1 ? Effect.succeed(1) : Deferred.await(gate).pipe(Effect.as(2));
            }),
            { refreshTrigger: trigger, keepAcrossSessions: true },
          );
          const registry = yield* mountEnvironmentQuery(harness.atom);
          expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

          // A reconnect on the same supervisor (server restart, network back) keeps the answer.
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ phase: "connecting", stage: "opening" }),
          );
          yield* Effect.yieldNow;
          yield* SubscriptionRef.set(
            harness.supervisorSession,
            Option.some({ ...QUERY_RPC_SESSION }),
          );
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ generation: 2 }),
          );
          yield* Effect.yieldNow;
          expect(executions).toBe(1);
          expect(Option.getOrNull(AsyncResult.value(registry.get(harness.atom)))).toBe(1);

          // Signed out and someone else paired on the same host: the first person's answer is gone
          // at once, not shown while the second person's is read.
          yield* harness.replaceSupervisor();
          yield* Effect.yieldNow;
          expect(executions).toBe(2);
          expect(Option.isNone(AsyncResult.value(registry.get(harness.atom)))).toBe(true);
          yield* Deferred.succeed(gate, undefined);
          expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);
        }),
      ),
  );

  it.effect("a subscription refused under one registration starts over under the next", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let subscriptions = 0;
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        const family = createEnvironmentSubscriptionAtomFamily(harness.runtime, {
          label: "test.registration-subscription",
          subscribe: () =>
            Stream.suspend(() => {
              subscriptions += 1;
              return subscriptions === 1
                ? Stream.fail(new Error("Refused for this person."))
                : Stream.make(subscriptions);
            }),
        });
        const atom = family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined });
        const registry = yield* mountEnvironmentQuery(atom);
        yield* Effect.yieldNow;
        expect(registry.get(atom)._tag).toBe("Failure");

        // Signed out and the owner paired on the same host: their stream, not the refusal.
        yield* harness.replaceSupervisor();
        yield* Effect.yieldNow;
        expect(Option.getOrNull(AsyncResult.value(registry.get(atom)))).toBe(2);
      }),
    ),
  );
});
