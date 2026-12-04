// @effect-diagnostics globalDate:off - Fixtures build ISO times relative to a fixed clock.
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  KinChatError,
  KinOrgId,
  KinPersonId,
  type EnvironmentId,
  type KinMessage,
  type KinMessageId,
  type KinOrgsListResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import * as runtimeState from "../state/runtime.ts";
import { KIN_FIXTURE_CHAT_ID, makeKinFixtureMessages } from "./kinChatFixtures.ts";
import {
  classifyKinSendFailure,
  createKinOutbox,
  KIN_MESSAGE_MAX_LENGTH,
  KIN_OUTBOX_STUCK_MS,
  kinOutboxRetractable,
  kinPendingStatus,
  splitKinOutbox,
  type KinOutboxRecord,
  type KinOutboxStorage,
  type KinSendOutcome,
} from "./kinOutbox.ts";
import { createKinOutboxDelivery } from "./kinOutboxDelivery.ts";
import { createKinOutboxRetry } from "./kinOutboxRetry.ts";

const ENV = "env-kin" as EnvironmentId;
const CHAT = KIN_FIXTURE_CHAT_ID;
const ownTemplate = makeKinFixtureMessages(1)[0]!;

/** The host's dedupe: one row per `clientMessageId`, and a repeat returns the first row. */
function makeHost() {
  const rows = new Map<string, KinMessage>();
  let online = false;
  let dropReplies = false;
  let refuse: string | null = null;
  const calls: string[] = [];
  const send = async (record: KinOutboxRecord): Promise<KinSendOutcome> => {
    calls.push(record.clientMessageId);
    if (!online) return { _tag: "offline" };
    if (refuse !== null) return { _tag: "rejected", message: refuse };
    let row = rows.get(record.clientMessageId);
    if (row === undefined) {
      row = {
        ...ownTemplate,
        messageId: `m${rows.size + 1}` as KinMessageId,
        seq: rows.size + 1,
        body: record.body,
        clientMessageId: record.clientMessageId,
      };
      rows.set(record.clientMessageId, row);
    }
    // The row committed but the reply never made it back.
    return dropReplies ? { _tag: "offline" } : { _tag: "sent", message: row };
  };
  return {
    rows,
    calls,
    send,
    setOnline: (value: boolean) => void (online = value),
    setDropReplies: (value: boolean) => void (dropReplies = value),
    setRefuse: (value: string | null) => void (refuse = value),
  };
}

function makeStorage(initial: string | null = null) {
  let payload: string | null = initial;
  const storage: KinOutboxStorage = {
    load: async () => payload,
    save: async (next) => void (payload = next),
  };
  return { storage, saved: () => (payload === null ? [] : JSON.parse(payload).entries) };
}

function setup(
  host = makeHost(),
  disk = makeStorage(),
  send: (record: KinOutboxRecord) => Promise<KinSendOutcome> = host.send,
  extra: {
    readonly maxEntries?: number;
    readonly warn?: (message: string) => void;
    readonly makeId?: () => string;
  } = {},
) {
  let id = 0;
  // Who this phone's session on the host is; undefined until the host has said.
  let person: string | null | undefined = "person-meera";
  const registry = AtomRegistry.make();
  const outbox = createKinOutbox({
    registry,
    storage: disk.storage,
    send,
    identity: () => person,
    makeId: () => `client-${++id}`,
    now: () => new Date("2026-11-08T09:00:00.000Z"),
    ...extra,
  });
  const chat = () => registry.get(outbox.chatAtom(ENV, CHAT));
  const full = () => registry.get(outbox.fullAtom(ENV));
  const pairAs = (next: string | null | undefined) => void (person = next);
  return { host, disk, outbox, chat, full, pairAs };
}

describe("kinOutbox", () => {
  it("sends a message written offline once the host reconnects, and only once", async () => {
    const { host, disk, outbox, chat } = setup();
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Ship it" });
    await outbox.deliver(ENV);
    expect(chat().map((entry) => entry.state)).toEqual(["waiting"]);
    expect(disk.saved()).toHaveLength(1);

    host.setOnline(true);
    await outbox.deliver(ENV);
    await outbox.deliver(ENV);
    expect([...host.rows.values()].map((row) => row.body)).toEqual(["Ship it"]);
    expect(chat().map((entry) => [entry.state, entry.sent?.messageId])).toEqual([["sent", "m1"]]);
    expect(disk.saved()).toEqual([]);
  });

  it("resends a send whose reply was lost under the same id, so the host keeps one row", async () => {
    const { host, outbox, chat } = setup();
    host.setOnline(true);
    host.setDropReplies(true);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Hello" });
    await outbox.deliver(ENV);
    expect(chat()[0]?.state).toBe("waiting");

    host.setDropReplies(false);
    await outbox.deliver(ENV);
    expect(host.calls).toEqual(["client-1", "client-1"]);
    expect(host.rows.size).toBe(1);
    expect(chat()[0]?.sent?.messageId).toBe("m1");
  });

  it("resends after an app restart mid-send, and the host still keeps one row", async () => {
    const host = makeHost();
    const disk = makeStorage();
    host.setOnline(true);
    // The first app commits the row on the host, then dies before the reply lands.
    const first = setup(host, disk, (record) => {
      void host.send(record);
      return new Promise(() => {});
    });
    await first.outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Before restart" });
    void first.outbox.deliver(ENV);
    await Promise.resolve();
    expect(first.chat()[0]?.state).toBe("sending");
    expect(disk.saved()).toHaveLength(1);

    const second = setup(host, disk);
    await second.outbox.load();
    expect(second.chat().map((entry) => [entry.clientMessageId, entry.state])).toEqual([
      ["client-1", "waiting"],
    ]);
    await second.outbox.deliver(ENV);
    expect(host.rows.size).toBe(1);
    expect(second.chat()[0]?.state).toBe("sent");
    expect(disk.saved()).toEqual([]);
  });

  it("sends an unsent message only as the person who wrote it, across a re-pair", async () => {
    const legacy = {
      environmentId: ENV,
      chatId: CHAT,
      clientMessageId: "client-old",
      body: "Written before authors were kept",
      createdAt: "2026-11-08T08:00:00.000Z",
      error: null,
    };
    for (const changed of [true, false]) {
      const { host, disk, outbox, chat, pairAs } = setup(
        makeHost(),
        makeStorage(JSON.stringify({ version: 1, entries: [legacy] })),
      );
      await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Meera's draft" });
      host.setOnline(true);
      // Re-paired as Dev: nothing goes out until the host says who this session is.
      pairAs(undefined);
      await outbox.deliver(ENV);
      pairAs("person-dev");
      await outbox.deliver(ENV);
      expect(host.calls).toEqual([]);

      await outbox.syncIdentity(ENV, "person-dev", changed);
      await outbox.deliver(ENV);
      if (changed) {
        // Dev changed places with Meera: neither her message nor the unowned one is his to send.
        expect(chat()).toEqual([]);
        expect(disk.saved()).toEqual([]);
        expect(host.calls).toEqual([]);
      } else {
        // The person never changed, so the unowned one was this session's and is Dev's now.
        expect(host.calls).toEqual(["client-old"]);
        expect(chat().map((entry) => [entry.clientMessageId, entry.state])).toEqual([
          ["client-old", "sent"],
          ["client-1", "waiting"],
        ]);
        pairAs("person-meera");
        await outbox.deliver(ENV);
        expect(host.calls).toEqual(["client-old", "client-1"]);
      }
    }
  });

  it("shows a duplicate ack and the stream's echo as one message", async () => {
    const { host, outbox, chat } = setup();
    host.setOnline(true);
    host.setDropReplies(true);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Once" });
    await outbox.deliver(ENV);
    const echoed = [...host.rows.values()];

    // Two reconnect triggers at once: the second waits behind the first, nothing is sent twice.
    host.setDropReplies(false);
    await Promise.all([outbox.deliver(ENV), outbox.deliver(ENV)]);
    expect(host.calls).toEqual(["client-1", "client-1"]);
    const ack = chat()[0]!.sent!;
    expect(ack).toEqual(echoed[0]);

    // Settled entries are never sent again.
    await outbox.deliver(ENV);
    expect(host.calls).toHaveLength(2);

    expect(splitKinOutbox(chat(), [])).toEqual({ acked: [ack], pending: [], echoed: [] });
    expect(splitKinOutbox(chat(), echoed)).toEqual({
      acked: [],
      pending: [],
      echoed: ["client-1"],
    });
  });

  it("settles a send the stream carries by clientMessageId, even with its reply lost", async () => {
    const { host, disk, outbox, chat } = setup();
    host.setOnline(true);
    host.setDropReplies(true);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Once" });
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Twice" });
    await outbox.deliver(ENV);
    expect(chat().map((entry) => entry.state)).toEqual(["waiting", "waiting"]);

    // The host holds only the first; the second is still pending.
    const streamed = [host.rows.get("client-1")!];
    const split = splitKinOutbox(chat(), streamed);
    expect(split).toMatchObject({ acked: [], echoed: ["client-1"] });
    expect(split.pending.map((entry) => entry.clientMessageId)).toEqual(["client-2"]);

    outbox.forgetEchoed(new Set(split.echoed));
    await outbox.flushWrites();
    expect(chat().map((entry) => entry.clientMessageId)).toEqual(["client-2"]);
    expect(disk.saved().map((entry: KinOutboxRecord) => entry.clientMessageId)).toEqual([
      "client-2",
    ]);
    host.setDropReplies(false);
    host.calls.length = 0;
    await outbox.deliver(ENV);
    expect(host.calls).toEqual(["client-2"]);
  });

  it("fails a refused send for good: kept across a restart, never resent, editable", async () => {
    const host = makeHost();
    const disk = makeStorage();
    host.setOnline(true);
    host.setRefuse("over the limit");
    const first = setup(host, disk);
    await first.outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Nope" });
    await first.outbox.deliver(ENV);
    expect(first.chat().map((entry) => [entry.state, entry.error])).toEqual([
      ["failed", "over the limit"],
    ]);

    const second = setup(host, disk);
    await second.outbox.load();
    host.setRefuse(null);
    await second.outbox.deliver(ENV);
    expect(second.chat()[0]?.state).toBe("failed");
    expect(host.calls).toEqual(["client-1"]);

    // Edit takes the body back and drops the entry, so the same id never goes out again.
    expect(await second.outbox.discard("client-1")).toBe("Nope");
    expect(second.chat()).toEqual([]);
    expect(disk.saved()).toEqual([]);
  });

  it("waits, not fails, when a send gets no reply, then resends under the same id", async () => {
    vi.useFakeTimers();
    try {
      const host = makeHost();
      host.setOnline(true);
      let hang = true;
      const { outbox, chat } = setup(host, makeStorage(), (record) =>
        hang ? new Promise(() => {}) : host.send(record),
      );
      await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Hello?" });
      const delivery = outbox.deliver(ENV);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(chat()[0]?.state).toBe("sending");
      await vi.advanceTimersByTimeAsync(1);
      await delivery;
      expect(chat()[0]?.state).toBe("waiting");

      hang = false;
      await outbox.deliver(ENV);
      expect(chat()[0]?.state).toBe("sent");
      expect(host.calls).toEqual(["client-1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can't take back a send that timed out, even after a restart: the host may hold it", async () => {
    vi.useFakeTimers();
    try {
      const host = makeHost();
      const disk = makeStorage();
      host.setOnline(true);
      // The host commits the row; the reply never arrives.
      const first = setup(host, disk, (record) => {
        void host.send(record);
        return new Promise(() => {});
      });
      await first.outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Maybe posted" });
      expect(kinOutboxRetractable(first.chat()[0]!)).toBe(true);
      const delivery = first.outbox.deliver(ENV);
      await vi.advanceTimersByTimeAsync(30_000);
      await delivery;
      expect(first.chat()[0]?.state).toBe("waiting");
      expect(kinOutboxRetractable(first.chat()[0]!)).toBe(false);
      expect(await first.outbox.discard("client-1")).toBeNull();

      const second = setup(host, disk);
      await second.outbox.load();
      expect(kinOutboxRetractable(second.chat()[0]!)).toBe(false);
      expect(await second.outbox.discard("client-1")).toBeNull();
      await second.outbox.deliver(ENV);
      expect(second.chat()[0]?.state).toBe("sent");
      expect(host.rows.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends at once when the host comes back on a new session, with the backoff reset", async () => {
    vi.useFakeTimers();
    try {
      const { host, outbox } = setup();
      const retry = createKinOutboxRetry({
        deliver: () => outbox.deliverConnected(() => new Set([ENV])),
        isForeground: () => true,
      });
      const connect = (session: number) => retry.sessionsChanged(new Set([`${ENV}:${session}`]));
      await connect(1);
      // Connected but failing: each queued send tries once, and the retries back off to a minute.
      for (const body of ["one", "two", "three"]) {
        await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body });
        await retry.run();
      }
      await vi.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000 + 40_000);
      expect(host.calls.length).toBe(3 + 4);

      // The host restarts on a new session, read as connected throughout. Nothing waits out
      // the minute.
      host.setOnline(true);
      await connect(2);
      expect([...host.rows.values()].map((row) => row.body)).toEqual(["one", "two", "three"]);
      expect(host.calls.length).toBe(7 + 3);

      // Failing again starts over at 5 s.
      host.setOnline(false);
      await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "four" });
      await retry.run();
      const calls = host.calls.length;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(host.calls.length).toBe(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.calls.length).toBe(calls + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the readable entries of a damaged file and warns", async () => {
    const good = {
      environmentId: ENV,
      chatId: CHAT,
      clientMessageId: "client-7",
      body: "Survivor",
      createdAt: "2026-11-08T09:00:00.000Z",
      error: null,
    };
    const warnings: string[] = [];
    const disk = makeStorage(
      JSON.stringify({ version: 1, entries: [{ clientMessageId: 3 }, good, "junk"] }),
    );
    const { outbox, chat } = setup(makeHost(), disk, undefined, {
      warn: (message) => void warnings.push(message),
    });
    await outbox.load();
    expect(chat().map((entry) => [entry.clientMessageId, entry.state])).toEqual([
      ["client-7", "waiting"],
    ]);
    expect(warnings).toEqual(["[kin-outbox] skipped corrupt entries"]);
    // An older build wrote no `attempted`, even mid-send, so it may be posted: no Delete.
    expect(kinOutboxRetractable(chat()[0]!)).toBe(false);
  });

  it("refuses a body over the limit and a send past the cap, queuing neither", async () => {
    const { host, outbox, chat, full } = setup(makeHost(), makeStorage(), undefined, {
      maxEntries: 2,
    });
    const long = "x".repeat(KIN_MESSAGE_MAX_LENGTH + 1);
    expect(await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: long })).toEqual({
      _tag: "too_long",
    });
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "one" });
    expect(full()).toBe(false);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "two" });
    // Full before the next send is tried, so the composer can disable Send up front.
    expect(full()).toBe(true);
    expect(await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "three" })).toEqual({
      _tag: "full",
    });
    expect(chat().map((entry) => entry.body)).toEqual(["one", "two"]);
    await outbox.discard(chat()[0]!.clientMessageId);
    expect(full()).toBe(false);
    // A sent message waiting for its echo no longer counts toward the cap.
    host.setOnline(true);
    await outbox.deliver(ENV);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "three" });
    expect(chat().map((entry) => entry.state)).toEqual(["sent", "waiting"]);
    expect(full()).toBe(false);
  });

  it("says whether a queued message is on disk, so a box keeps words this device never kept", async () => {
    const disk = makeStorage();
    let full = true;
    const failing = {
      ...disk,
      storage: {
        ...disk.storage,
        save: (next: string) =>
          full ? Promise.reject(new Error("disk full")) : disk.storage.save(next),
      },
    };
    const { outbox } = setup(makeHost(), failing, undefined, { warn: () => undefined });
    const send = (body: string) => outbox.enqueue({ environmentId: ENV, chatId: CHAT, body });
    expect(await send("Rent for March")).toMatchObject({ _tag: "queued", saved: false });
    expect(disk.saved()).toEqual([]);
    full = false;
    expect(await send("Rent for April")).toMatchObject({ _tag: "queued", saved: true });
    expect(disk.saved().map((entry: { body: string }) => entry.body)).toContain("Rent for April");
  });

  it("forgets acked entries the stream holds, and a removed environment's entries", async () => {
    const { host, disk, outbox, chat } = setup();
    host.setOnline(true);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "acked" });
    await outbox.deliver(ENV);
    outbox.forgetEchoed(new Set(["client-1"]));
    expect(chat()).toEqual([]);

    host.setOnline(false);
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "unsent" });
    await outbox.clearEnvironment(ENV);
    expect(chat()).toEqual([]);
    expect(disk.saved()).toEqual([]);
  });

  it("keeps another tab's unsent message on disk when this tab saves its own", async () => {
    const host = makeHost();
    const disk = makeStorage();
    const first = setup(host, disk);
    let id = 0;
    const second = setup(host, disk, host.send, { makeId: () => `tab-b-${++id}` });
    await first.outbox.load();
    await second.outbox.load();
    await first.outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Written in tab A" });
    await second.outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Written in tab B" });
    expect(disk.saved().map((entry: { body: string }) => entry.body)).toEqual([
      "Written in tab A",
      "Written in tab B",
    ]);
    // Tab B sends its own and forgets it; tab A's still waits on disk for the next load.
    host.setOnline(true);
    await second.outbox.deliver(ENV);
    expect(disk.saved().map((entry: { body: string }) => entry.body)).toEqual(["Written in tab A"]);
    // A tab that removes the environment takes every tab's messages there with it.
    await second.outbox.clearEnvironment(ENV);
    expect(disk.saved()).toEqual([]);
  });

  it("drops a discarded send from memory and disk", async () => {
    const { host, disk, outbox, chat } = setup();
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Never mind" });
    expect(await outbox.discard("client-1")).toBe("Never mind");
    expect(chat()).toEqual([]);
    expect(disk.saved()).toEqual([]);
    // A queued message deleted before the host came back never goes out.
    host.setOnline(true);
    await outbox.deliver(ENV);
    expect(host.calls).toEqual([]);
  });

  it("refuses to discard a send already in flight, which still settles as sent", async () => {
    const host = makeHost();
    host.setOnline(true);
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    const { outbox, chat } = setup(host, makeStorage(), (record) => {
      started();
      return gate.then(() => host.send(record));
    });
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "Racing" });
    const delivering = outbox.deliver(ENV);
    await inFlight;
    expect(chat()[0]?.state).toBe("sending");
    expect(await outbox.discard("client-1")).toBeNull();
    release();
    await delivering;
    expect([...host.rows.values()].map((row) => row.body)).toEqual(["Racing"]);
    expect(chat().map((entry) => entry.state)).toEqual(["sent"]);
  });

  it("delivers in the order written and keeps pending bubbles in that order", async () => {
    const { host, outbox, chat } = setup();
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "one" });
    await outbox.enqueue({ environmentId: ENV, chatId: CHAT, body: "two" });
    expect(splitKinOutbox(chat(), []).pending.map((entry) => entry.body)).toEqual(["one", "two"]);
    host.setOnline(true);
    await outbox.deliver(ENV);
    expect([...host.rows.values()].map((row) => [row.seq, row.body])).toEqual([
      [1, "one"],
      [2, "two"],
    ]);
  });
});

function setupDelivery() {
  vi.useFakeTimers();
  const disk = makeStorage();
  const host = makeHost();
  const registry = AtomRegistry.make();
  const generation = Atom.make(1);
  const generationSpy = vi
    .spyOn(runtimeState, "environmentSessionGenerationAtom")
    .mockReturnValue(generation);
  const orgs = Atom.make<AsyncResult.AsyncResult<KinOrgsListResult>>(AsyncResult.initial()).pipe(
    Atom.keepAlive,
  );
  const presentationsAtom = Atom.make(
    new Map<EnvironmentId, EnvironmentPresentation>([
      [
        ENV,
        {
          entry: {
            target: new PrimaryConnectionTarget({
              environmentId: ENV,
              label: "Ambermill",
              httpBaseUrl: "http://ambermill.example.test",
              wsBaseUrl: "ws://ambermill.example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
          connection: { phase: "connected", error: null, traceId: null },
          serverConfig: null,
          refusedRouteIds: [],
        },
      ],
    ]),
  );
  let id = 0;
  let replyGate: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  const delivery = createKinOutboxDelivery({
    runtime: Atom.runtime(
      Layer.effect(EnvironmentRegistry, Effect.die("Unexpected registry read")),
    ),
    registry,
    kinClient: {
      orgs: () => orgs,
      send: {
        label: "test.send",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        permissionStateAtom: () => Atom.make<"granted">("granted"),
        run: (_, { environmentId, input: { chatId, clientMessageId, body } }) =>
          Effect.gen(function* () {
            // Bound the broken loop on BASE so the clock can reach the assertion.
            if (host.calls.length === 10) host.setDropReplies(false);
            const outcome = yield* Effect.promise(() =>
              host.send({
                environmentId,
                chatId,
                clientMessageId,
                body,
                error: null,
                createdAt: "2026-11-08T09:00:00.000Z",
              }),
            );
            const gate = replyGate;
            if (gate !== undefined) yield* Effect.promise(() => gate);
            if (outcome._tag === "sent") return outcome.message;
            return yield* new KinChatError({ reason: "unavailable", message: "No reply" });
          }),
      },
    },
    presentationsAtom,
    storage: disk.storage,
    makeId: () => `client-${++id}`,
    isForeground: () => true,
  });
  host.setOnline(true);
  const pairAs = (person: string | undefined) =>
    registry.set(
      orgs,
      person === undefined
        ? AsyncResult.initial()
        : AsyncResult.success({
            orgs: [],
            me: [{ orgId: KinOrgId.make("ambermill"), personId: KinPersonId.make(person) }],
          }),
    );
  pairAs("meera");
  return {
    host,
    disk,
    holdReply: () => {
      const gate = Promise.withResolvers<void>();
      replyGate = gate.promise;
      return () => {
        replyGate = undefined;
        gate.resolve();
      };
    },
    pairAs,
    retry: delivery.retry,
    reconnect: () => registry.update(generation, (current) => current + 1),
    followSessions: () => {
      unsubscribe = delivery.followSessions();
      return vi.advanceTimersByTimeAsync(0);
    },
    enqueue: (body: string) =>
      delivery.kinOutbox.enqueue({ environmentId: ENV, chatId: CHAT, body }),
    chat: () => registry.get(delivery.kinOutbox.chatAtom(ENV, CHAT)),
    expectNextAfter: async (ms: number) => {
      const before = host.calls.length;
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(host.calls).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.calls).toHaveLength(before + 1);
    },
    [Symbol.dispose]: () => {
      unsubscribe?.();
      delivery.retry.pause();
      registry.dispose();
      generationSpy.mockRestore();
      vi.useRealTimers();
    },
  };
}

describe("createKinOutboxDelivery", () => {
  it("backs off on a connected host and keeps one message and ID through a lost reply", async () => {
    using t = setupDelivery();
    t.host.setDropReplies(true);
    await t.followSessions();
    const release = t.holdReply();
    await t.enqueue("Send the invoice");
    const sending = t.retry.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toEqual(["client-1"]);
    release();
    await sending;
    await vi.advanceTimersByTimeAsync(0);

    expect(t.host.calls).toEqual(["client-1"]);
    for (const ms of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) await t.expectNextAfter(ms);
    expect(t.chat()).toMatchObject([{ state: "waiting", clientMessageId: "client-1" }]);
    expect(t.disk.saved()).toMatchObject([
      { body: "Send the invoice", clientMessageId: "client-1" },
    ]);

    t.host.setDropReplies(false);
    await t.expectNextAfter(60_000);
    expect(t.host.calls).toEqual(Array.from({ length: 8 }, () => "client-1"));
    expect([...t.host.rows.values()]).toMatchObject([{ body: "Send the invoice" }]);
    expect(t.chat()).toMatchObject([{ state: "sent", clientMessageId: "client-1" }]);
    expect(t.disk.saved()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.host.calls).toHaveLength(8);
  });

  it("wakes immediately for a new generation and on resume, each resetting the wait", async () => {
    using t = setupDelivery();
    t.host.setDropReplies(true);
    await t.enqueue("Send the invoice");
    await t.followSessions();
    await t.expectNextAfter(5_000);
    await t.expectNextAfter(10_000);

    t.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toHaveLength(4);
    await t.expectNextAfter(5_000);

    t.retry.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.host.calls).toHaveLength(5);
    await t.retry.resume();
    expect(t.host.calls).toHaveLength(6);
    await t.expectNextAfter(5_000);

    const release = t.holdReply();
    await t.expectNextAfter(10_000);
    t.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toHaveLength(8);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toHaveLength(9);
    await t.expectNextAfter(5_000);
  });

  it("wakes on identity resolution and re-pairing, sending only as the current person", async () => {
    using t = setupDelivery();
    await t.enqueue("Meera's message");
    t.pairAs("rhea");
    await t.enqueue("Rhea's message");
    t.pairAs(undefined);
    await t.followSessions();
    expect(t.host.calls).toEqual([]);

    t.host.setDropReplies(true);
    t.pairAs("meera");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toEqual(["client-1"]);
    expect(t.chat()).toMatchObject([{ state: "waiting" }, { state: "waiting" }]);

    t.host.setDropReplies(false);
    t.pairAs("rhea");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toEqual(["client-1", "client-2"]);
    expect(t.chat()).toMatchObject([{ state: "waiting" }, { state: "sent" }]);

    t.pairAs("meera");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.host.calls).toEqual(["client-1", "client-2", "client-1"]);
    expect(t.chat()).toMatchObject([{ state: "sent" }, { state: "sent" }]);
  });
});

describe("kinPendingStatus", () => {
  it("says a message left unsent for a few minutes is not sent yet, connected or not", () => {
    const written = Date.parse("2026-11-17T09:00:00.000Z");
    const entry = (state: "waiting" | "sending" | "failed") => ({
      environmentId: ENV,
      chatId: CHAT,
      clientMessageId: "client-1",
      body: "Invented note",
      createdAt: new Date(written).toISOString(),
      error: state === "failed" ? "this chat is gone" : null,
      state,
      sent: null,
    });
    const early = written + 60_000;
    const late = written + KIN_OUTBOX_STUCK_MS;
    expect(kinPendingStatus(entry("waiting"), false, early)).toEqual({
      kind: "waiting",
      text: "Waiting for connection",
      stuckInMs: KIN_OUTBOX_STUCK_MS - 60_000,
    });
    expect(kinPendingStatus(entry("waiting"), true, early)).toMatchObject({
      kind: "sending",
      stuckInMs: KIN_OUTBOX_STUCK_MS - 60_000,
    });
    expect(kinPendingStatus(entry("waiting"), false, late)).toEqual({
      kind: "stuck",
      text: "Not sent yet",
    });
    // A page that reads as connected but never gets it out doesn't keep saying "Sending…".
    expect(kinPendingStatus(entry("waiting"), true, late).kind).toBe("stuck");
    // An attempt under way is still on its way; a refusal says why, however old.
    expect(kinPendingStatus(entry("sending"), false, late).kind).toBe("sending");
    expect(kinPendingStatus(entry("failed"), false, late).text).toBe("Not sent: this chat is gone");
  });
});

describe("classifyKinSendFailure", () => {
  it("fails only a typed refusal; a Kin outage or any other error waits to resend", () => {
    const refused = (reason: KinChatError["reason"]) =>
      classifyKinSendFailure(new KinChatError({ reason, message: "Cannot do that" }));
    expect(refused("limit")).toEqual({ _tag: "rejected", message: "over the limit" });
    expect(refused("invalid_state")._tag).toBe("rejected");
    expect(refused("not_allowed")._tag).toBe("rejected");
    expect(refused("disabled")).toEqual({
      _tag: "rejected",
      message: "Avalon Flow is turned off on this server",
    });
    expect(
      classifyKinSendFailure(
        new EnvironmentAuthorizationError({
          message: "no scope",
          requiredScope: AuthOrchestrationOperateScope,
        }),
      )._tag,
    ).toBe("rejected");
    expect(refused("unavailable")._tag).toBe("offline");
    expect(classifyKinSendFailure({ _tag: "ConnectionTransientError" })._tag).toBe("offline");
    // A reply that fails to decode, or anything unknown, may hide a committed send.
    expect(classifyKinSendFailure(new Error("Expected KinMessage"))._tag).toBe("offline");
  });
});
