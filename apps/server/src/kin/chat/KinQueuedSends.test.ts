import { assert, describe, it } from "@effect/vitest";
import {
  KIN_TEAM_ROOM_TEAM_ID,
  KinAgentId,
  KinChatError,
  KinChatId,
  KinMemberId,
  KinMessageId,
  KinPersonId,
  KinWakeupId,
  type KinQueuedId,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
  type KinEvent,
  type KinMessage,
  type KinQueuedAddInput,
  type KinQueuedAddResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { provideDeterministicTestRuntime } from "../../orchestration-v2/testkit/DeterministicRuntime.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ChatWake from "../lead/ChatWake.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as KinStop from "../lead/KinStop.ts";
import { runQuiet } from "../lead/quietRunCard.ts";
import * as WakeupRunner from "../lead/WakeupRunner.ts";
import * as Runner from "../lead/WakeupRunner.testkit.ts";
import { leaverChatOwn } from "../people/leaver.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as Presence from "../reply/KinPresence.ts";
import { projection } from "../triggers/threadProjection.testkit.ts";
import type { ActionTap } from "../widgets/cardActions.ts";
import * as Hub from "./KinChatHub.ts";
import * as Repository from "./KinChatRepository.ts";
import * as Service from "./KinChatService.ts";
import * as Groups from "./KinGroups.ts";
import * as Identity from "./KinIdentity.ts";
import * as Queued from "./KinQueuedSends.ts";
import * as RefreshHub from "./KinRefreshHub.ts";
import { queuedRequest, queuedSubscription } from "./rpcHandlers.ts";
import { environment } from "./TaskCard.testkit.ts";

const at = "1970-01-01T00:00:00.000Z";
/** Run once each posted message's transaction commits, in the poster's fiber: a race made exact. */
let afterPosted: ((message: KinMessage) => Effect.Effect<void>) | undefined;
const hookedHub = Layer.effect(
  Hub.KinChatHub,
  Effect.gen(function* () {
    const hub = yield* Hub.KinChatHub;
    const sql = yield* SqlClient.SqlClient;
    return Hub.KinChatHub.of({
      ...hub,
      publish: (event) =>
        hub
          .publish(event)
          .pipe(
            Effect.andThen(
              sql.afterCommit(
                Effect.suspend(() =>
                  event.type === "message.posted" && afterPosted !== undefined
                    ? afterPosted(event.message)
                    : Effect.void,
                ),
              ),
            ),
          ),
    });
  }),
).pipe(Layer.provide(Hub.layer));
const chatLayer = Layer.mergeAll(Groups.layer, Service.layer, KinEventQueue.layer).pipe(
  Layer.provideMerge(
    Identity.KinIdentity.layer.pipe(
      Layer.provide(
        Layer.succeed(Identity.KinIdentityConfig, {
          orgName: "Kin",
          ownerHandle: "owner",
          ownerDisplayName: "Owner",
        }),
      ),
    ),
  ),
  Layer.provideMerge(Presence.layer),
  Layer.provideMerge(hookedHub),
  Layer.provideMerge(RefreshHub.layer),
  Layer.provideMerge(Repository.layer),
  Layer.provideMerge(Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory)),
  Layer.provideMerge(environment),
);
const layer = Layer.mergeAll(Queued.layer, KinStop.layer).pipe(Layer.provideMerge(chatLayer));
/** While set, the wake listener takes no posted message until it opens. */
let wakeGate: Deferred.Deferred<void> | undefined;
/** While set, runs as a Stop's interrupt reaches the provider: Stop's hold and mark are made. */
let onInterrupt: Effect.Effect<void> | undefined;
const FULL = "Up to 5 can wait. Send one now or remove one.";
// The fields Stop reads of a run; nothing else of it is used here.
const liveRun = { id: RunId.make("live-run") } as unknown as OrchestrationV2Run;
/** A lead's thread with a run always live, as far as Stop goes. */
const liveThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadProjection: () => Effect.succeed({ ...projection(Runner.orgId), runs: [liveRun] }),
  interruptThread: () =>
    Effect.suspend(() => onInterrupt ?? Effect.void).pipe(
      Effect.as({ type: "no_active_run" as const }),
    ),
});

/** The owner, Ada and Ben (leads, each with his direct chat), Priya, and a group of three. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* Repository.KinChatRepository;
  const chats = yield* Service.KinChatService;
  const groups = yield* Groups.KinGroups;
  const identity = yield* Identity.KinIdentity;
  const queue = yield* KinEventQueue.KinEventQueue;
  const hub = yield* Hub.KinChatHub;
  const queued = yield* Queued.KinQueuedSends;
  const stop = yield* KinStop.KinStop;
  const { owner } = identity;
  const { orgId } = owner;
  const ada = KinAgentId.make("ada");
  yield* repo.insertAgent({
    orgId,
    agentId: ada,
    ownerPersonId: owner.personId,
    displayName: "Ada",
    role: "lead",
    createdAt: at,
  });
  yield* identity.registerAgentThread({ orgId, agentId: ada, threadId: ThreadId.make("ada-t") });
  const direct = (yield* chats.createDirect(owner, { orgId, agentId: ada })).chatId;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${ada}, ${orgId}, 'Ada', 0, '{}', '[]', ${direct})`;
  const ben = KinAgentId.make("ben");
  yield* repo.insertAgent({
    orgId,
    agentId: ben,
    ownerPersonId: owner.personId,
    displayName: "Ben",
    role: "lead",
    createdAt: at,
  });
  yield* identity.registerAgentThread({ orgId, agentId: ben, threadId: ThreadId.make("ben-t") });
  const bens = (yield* chats.createDirect(owner, { orgId, agentId: ben })).chatId;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${ben}, ${orgId}, 'Ben', 0, '{}', '[]', ${bens})`;
  const priyaId = KinPersonId.make("priya");
  yield* repo.insertPerson({
    orgId,
    personId: priyaId,
    handle: priyaId,
    displayName: KinPersonId.make("Priya"),
    githubLogin: null,
    createdAt: at,
  });
  const priya = { _tag: "person" as const, orgId, personId: priyaId };
  const group = (yield* groups.create([owner], {
    orgId,
    title: "Launch",
    agentIds: [ada],
    personIds: [priyaId],
  })).chatId;
  // Kin's Stop, wired as the lead runtime wires it.
  const fanOut = yield* KinStop.makeFanOut(Option.none(), Option.some(queued)).pipe(
    Effect.provide(liveThreads),
  );
  yield* stop.attach(fanOut);

  // The wake listener, and a marker it has pulled: it takes one event at a time.
  const seen = yield* Queue.unbounded<string>();
  yield* Layer.build(
    ChatWake.layer.pipe(
      Layer.provide(
        Layer.succeed(Hub.KinChatHub, {
          ...hub,
          subscribeAll: hub.subscribeAll.pipe(
            Effect.map((events) =>
              events.pipe(
                Stream.tap((event) =>
                  Effect.suspend(() =>
                    event.type === "message.posted" && wakeGate !== undefined
                      ? Deferred.await(wakeGate)
                      : Effect.void,
                  ),
                ),
                Stream.tap((event) =>
                  event.type === "message.posted"
                    ? Queue.offer(seen, event.message.messageId)
                    : Effect.void,
                ),
              ),
            ),
          ),
        }),
      ),
    ),
  );
  let counter = 0;
  const settle = Effect.gen(function* () {
    const marker = KinMessageId.make(`marker-${++counter}`);
    yield* hub.publish({
      type: "message.posted",
      orgId,
      message: {
        orgId,
        chatId: direct,
        messageId: marker,
        seq: 0,
        author: { _tag: "system" },
        authorRole: "member",
        kind: "system",
        body: "",
        intent: null,
        mentions: [],
        replyTo: null,
        widgetId: null,
        floorRunId: null,
        status: "posted",
        sentBy: null,
        createdAt: at,
        editedAt: null,
      },
    });
    while ((yield* Queue.take(seen)) !== marker);
  });
  const ask = Effect.fn("test.ask")(function* (chatId: KinChatId, body = "Invented question") {
    const message = yield* chats.send(owner, { chatId, body, clientMessageId: `ask-${++counter}` });
    yield* settle;
    return message;
  });
  /** Claims what is queued for the agent, as its runner would; the wake-up stays running. */
  const claim = Effect.fn("test.claim")(function* (agentId: KinAgentId = ada) {
    const wakeupId = KinWakeupId.make(`wakeup-${++counter}`);
    yield* TestClock.adjust("2 seconds");
    const events = yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: "t" }));
    // The runner's thread for it, which Stop interrupts.
    yield* sql`UPDATE kin_wakeups SET thread_id = ${`${agentId}-t`} WHERE wakeup_id = ${wakeupId}`;
    return { wakeupId, events };
  });
  /** A run the agent has going in this chat, about the owner's question there. */
  const running = Effect.fn("test.running")(function* (
    chatId: KinChatId,
    agentId: KinAgentId = ada,
  ) {
    yield* ask(chatId);
    return (yield* claim(agentId)).wakeupId;
  });
  const end = Effect.fn("test.end")(function* (
    wakeupId: KinWakeupId,
    status: "completed" | "timed_out" | "interrupted" = "completed",
  ) {
    yield* queue.finish({ orgId, wakeupId, status });
    yield* queued.deliverDue(orgId);
    yield* settle;
  });
  /** The owner's Stop on a wake-up, from its presence line. */
  const stopNow = (wakeupId: KinWakeupId) => stop.interrupt([owner], { orgId, wakeupId });
  const add = (
    who: Identity.PersonIdentity,
    chatId: KinChatId,
    body: string,
    extra: Partial<KinQueuedAddInput> = {},
  ) => queued.add([who], { chatId, body, clientMessageId: `typed-${++counter}`, ...extra });
  const waiting = Effect.fn("test.waiting")(function* (
    who: Identity.PersonIdentity,
    chatId: KinChatId,
  ) {
    const first = yield* queued.subscribe([who], { chatId }).pipe(Stream.runHead);
    return Option.getOrThrow(first).queued;
  });
  /** A member's id in the chat. */
  const memberOf = Effect.fn("test.memberOf")(function* (chatId: KinChatId, id: string) {
    const [row] = yield* sql<{ memberId: string }>`SELECT member_id AS "memberId"
      FROM kin_chat_members WHERE chat_id = ${chatId} AND (agent_id = ${id} OR person_id = ${id})
        AND left_at IS NULL`;
    return KinMemberId.make(row!.memberId);
  });
  /** Messages in the chat with this body: what a person would read there. */
  const said = (chatId: KinChatId, body: string) =>
    sql<{ messageId: string }>`SELECT message_id AS "messageId" FROM kin_messages
      WHERE chat_id = ${chatId} AND body = ${body} ORDER BY seq`;
  /** Each row's state, read without decoding it. */
  const states = sql<{ state: string }>`SELECT state FROM kin_queued_sends
    ORDER BY created_at, rowid`;
  return {
    sql,
    repo,
    chats,
    groups,
    queue,
    queued,
    stop,
    fanOut,
    owner,
    orgId,
    ada,
    ben,
    memberOf,
    priya,
    direct,
    bens,
    group,
    settle,
    ask,
    claim,
    running,
    end,
    stopNow,
    add,
    waiting,
    said,
    states,
  };
});

const queuedOf = (result: KinQueuedAddResult) => {
  if (result._tag !== "queued") throw new Error("Expected it to wait, but it was sent.");
  return result.queued;
};
const reason = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
  );
const eventMessages = (events: ReadonlyArray<KinEvent>) =>
  events.flatMap((event) => (event._tag === "chat.message" ? [event.messageId] : []));
const reset = Effect.sync(() => {
  afterPosted = undefined;
  wakeGate = undefined;
  onInterrupt = undefined;
});

describe("KinQueuedSends", () => {
  it.effect("a waiting message survives a restart and goes once when its run ends", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queue, orgId, said, settle, waiting } = yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "Then draft the invented reply"));
      assert.deepStrictEqual(yield* said(direct, "Then draft the invented reply"), []);
      // A new host process: nothing of the service's memory, the same database.
      yield* Effect.gen(function* () {
        const restarted = yield* Queued.KinQueuedSends;
        assert.strictEqual((yield* waiting(owner, direct)).length, 1);
        yield* restarted.deliverDue(orgId);
        assert.deepStrictEqual(yield* said(direct, "Then draft the invented reply"), []);
        yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
        yield* restarted.deliverDue(orgId);
        yield* restarted.deliverDue(orgId);
        yield* settle;
      }).pipe(Effect.provide(Layer.fresh(Queued.layer)));
      assert.strictEqual((yield* said(direct, "Then draft the invented reply")).length, 1);
      assert.deepStrictEqual(yield* waiting(owner, direct), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("two sweeps at once send it once", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queue, queued, chats, orgId, said } = yield* seed;
      const run = yield* running(direct);
      const clientMessageId = "typed-once";
      const row = queuedOf(yield* add(owner, direct, "Only once", { clientMessageId }));
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* Effect.all([queued.deliverDue(orgId), queued.deliverDue(orgId)], {
        concurrency: "unbounded",
      });
      const [sent, ...more] = yield* said(direct, "Only once");
      assert.isDefined(sent);
      assert.deepStrictEqual(more, []);
      // A retry after the commit finds the message by its client id, as a resend does.
      const again = yield* chats.send(owner, {
        chatId: direct,
        clientMessageId,
        body: "Only once",
      });
      assert.strictEqual(again.messageId, sent?.messageId);
      const [replayed] = (yield* queued.send([owner], {
        chatId: direct,
        queuedIds: [row.queuedId],
      })).messages;
      assert.strictEqual(replayed?.messageId, sent?.messageId);
      const added = yield* add(owner, direct, "Only once", { clientMessageId });
      assert.strictEqual(
        sent?.messageId,
        added._tag === "sent" ? added.message.messageId : "not sent",
      );
      assert.strictEqual((yield* said(direct, "Only once")).length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a removed message never goes", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, queue, queued, orgId, said } = yield* seed;
      const first = yield* running(direct);
      const removed = queuedOf(yield* add(owner, direct, "Never mind this one"));
      yield* queued.remove([owner], { chatId: direct, queuedId: removed.queuedId });
      yield* end(first);
      assert.deepStrictEqual(yield* said(direct, "Never mind this one"), []);
      // Remove and delivery race: exactly one of them wins.
      const second = yield* running(direct);
      const raced = queuedOf(yield* add(owner, direct, "Raced"));
      yield* queue.finish({ orgId, wakeupId: second, status: "completed" });
      const [removal] = yield* Effect.all(
        [
          queued.remove([owner], { chatId: direct, queuedId: raced.queuedId }).pipe(Effect.exit),
          queued.deliverDue(orgId),
        ],
        { concurrency: "unbounded" },
      );
      const sent = (yield* said(direct, "Raced")).length;
      assert.strictEqual(sent, removal._tag === "Success" ? 0 : 1);
      if (removal._tag === "Failure")
        assert.strictEqual(
          yield* reason(queued.remove([owner], { chatId: direct, queuedId: raced.queuedId })),
          "not_found",
        );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("it goes into the chat it was typed in, never into a run for another chat", () =>
    Effect.gen(function* () {
      const seeded = yield* seed;
      const { owner, direct, group, running, add, ask, end, claim, queue, queued, orgId, ada } =
        seeded;
      const { said, settle } = seeded;
      const first = yield* running(direct);
      queuedOf(yield* add(owner, direct, "For the direct chat"));
      const inGroup = yield* ask(group, "Meanwhile in the group");
      // Ada's run ends and her next one is the group's, before the waiting message goes.
      yield* queue.finish({ orgId, wakeupId: first, status: "completed" });
      const next = yield* claim();
      assert.deepStrictEqual(eventMessages(next.events), [inGroup.messageId]);
      yield* queued.deliverDue(orgId);
      yield* settle;
      const [delivered] = yield* said(direct, "For the direct chat");
      assert.isDefined(delivered);
      const steered = yield* queue.steer({ orgId, agentId: ada, wakeupId: next.wakeupId });
      assert.deepStrictEqual(eventMessages(steered), []);
      yield* end(next.wakeupId);
      const after = yield* claim();
      assert.deepStrictEqual(eventMessages(after.events), [delivered?.messageId]);
      assert.isTrue(after.events.every((event) => "chatId" in event && event.chatId === direct));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("three waiting messages become one turn", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, claim, sql } = yield* seed;
      const first = yield* running(direct);
      for (const body of ["One", "Two", "Three"]) queuedOf(yield* add(owner, direct, body));
      yield* end(first);
      // Posted together, in the order they were typed.
      const sent = yield* sql<{ messageId: string; body: string }>`SELECT message_id AS "messageId",
          body FROM kin_messages WHERE chat_id = ${direct} AND body IN ('One', 'Two', 'Three')
        ORDER BY seq`;
      assert.deepStrictEqual(
        sent.map((row) => row.body),
        ["One", "Two", "Three"],
      );
      const next = yield* claim();
      assert.deepStrictEqual(
        eventMessages(next.events).toSorted(),
        sent.map((row) => row.messageId).toSorted(),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a run that ends by silence still delivers", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, said, waiting } = yield* seed;
      const first = yield* running(direct);
      queuedOf(yield* add(owner, direct, "After the quiet run"));
      yield* end(first, "timed_out");
      assert.strictEqual((yield* said(direct, "After the quiet run")).length, 1);
      assert.deepStrictEqual(yield* waiting(owner, direct), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a person's Stop holds them, and only the author's send moves them", () =>
    Effect.gen(function* () {
      const { owner, priya, direct, running, add, queue, queued, orgId, sql, said, waiting } =
        yield* seed;
      const first = yield* running(direct);
      const row = queuedOf(yield* add(owner, direct, "Held after Stop"));
      // KinStop's own mark on what the stopped run held, before the run ends interrupted.
      yield* sql`UPDATE kin_events SET state = 'done', json = json_set(json, '$._personStopped', 1)
        WHERE org_id = ${orgId} AND wakeup_id = ${first} AND state = 'claimed'`;
      yield* queue.finish({ orgId, wakeupId: first, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => [one.queuedId, one.state]),
        [[row.queuedId, "held"]],
      );
      assert.deepStrictEqual(yield* said(direct, "Held after Stop"), []);
      const input = { chatId: direct, queuedIds: [row.queuedId] };
      assert.strictEqual(yield* reason(queued.send([priya], input)), "not_found");
      const { messages } = yield* queued.send([owner], input);
      assert.deepStrictEqual(
        messages.map((message) => [message.chatId, message.body]),
        [[direct, "Held after Stop"]],
      );
      assert.deepStrictEqual(yield* waiting(owner, direct), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("only the author can list, edit, remove or send", () =>
    Effect.gen(function* () {
      const { owner, priya, direct, running, add, queued } = yield* seed;
      yield* running(direct);
      // The owner's list, live: it shows the add once its first read is out.
      const first = yield* Deferred.make<void>();
      const live = yield* queued.subscribe([owner], { chatId: direct }).pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(first);
      const mine = queuedOf(yield* add(owner, direct, "The owner's own"));
      const lists = yield* Fiber.join(live);
      assert.deepStrictEqual(
        Array.from(lists, (list) => list.queued.map((one) => [one.body, one.agentId])),
        [[], [["The owner's own", "ada"]]],
      );
      const target = { chatId: direct, queuedId: mine.queuedId };
      assert.strictEqual(
        yield* reason(queued.subscribe([priya], { chatId: direct }).pipe(Stream.runHead)),
        "not_found",
      );
      assert.strictEqual(
        yield* reason(queued.edit([priya], { ...target, body: "x" })),
        "not_found",
      );
      assert.strictEqual(yield* reason(queued.remove([priya], target)), "not_found");
      assert.strictEqual(
        yield* reason(queued.send([priya], { chatId: direct, queuedIds: [mine.queuedId] })),
        "not_found",
      );
      const edited = yield* queued.edit([owner], { ...target, body: "The owner's, edited" });
      assert.deepStrictEqual(
        [edited.body, edited.agentId, edited.state],
        ["The owner's, edited", "ada", "waiting"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("with nothing running for its agent here, add sends at once", () =>
    Effect.gen(function* () {
      const { owner, direct, add, sql, said } = yield* seed;
      const result = yield* add(owner, direct, "Straight in", { clientMessageId: "typed-now" });
      assert.strictEqual(result._tag, "sent");
      const [sent] = yield* said(direct, "Straight in");
      assert.strictEqual(
        sent?.messageId,
        result._tag === "sent" ? result.message.messageId : "not sent",
      );
      const again = yield* add(owner, direct, "Straight in", { clientMessageId: "typed-now" });
      assert.strictEqual(
        sent?.messageId,
        again._tag === "sent" ? again.message.messageId : "not sent",
      );
      assert.deepStrictEqual(yield* sql`SELECT queued_id FROM kin_queued_sends`, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a sixth is refused", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queued } = yield* seed;
      yield* running(direct);
      const rows = [];
      for (const n of [1, 2, 3, 4, 5]) rows.push(queuedOf(yield* add(owner, direct, `Item ${n}`)));
      const refused = yield* add(owner, direct, "Item 6").pipe(Effect.flip);
      assert.deepStrictEqual(
        ["reason" in refused && refused.reason, "reason" in refused && refused.message],
        ["invalid_state", FULL],
      );
      yield* queued.remove([owner], { chatId: direct, queuedId: rows[0]!.queuedId });
      queuedOf(yield* add(owner, direct, "Item 6"));
    }).pipe(Effect.provide(layer)),
  );

  // The re-check's discussion test drove a stored set of several agents into the Team room; that
  // path is gone. What stands in its place: no chat but a direct one keeps a waiting message.
  it.effect(
    "only a direct chat keeps a waiting message: a group and the Team room send it now",
    () =>
      Effect.gen(function* () {
        const { owner, group, ben, running, add, groups, sql, said } = yield* seed;
        yield* groups.addMember([owner], {
          chatId: group,
          principal: { _tag: "agent", agentId: ben },
        });
        yield* running(group);
        const bodies = [
          "For the group while Ada works",
          "Ada and Ben: settle the invented date",
          "Ada, check the invented list",
        ];
        // A group with its agent at work: refused, nothing kept, nothing posted.
        assert.strictEqual(yield* reason(add(owner, group, bodies[0]!)), "needs_send_now");
        // The Team room, naming both agents or one.
        yield* sql`UPDATE kin_chats SET kind = 'team_group', team_id = ${KIN_TEAM_ROOM_TEAM_ID}
        WHERE chat_id = ${group}`;
        for (const body of bodies.slice(1))
          assert.strictEqual(yield* reason(add(owner, group, body)), "needs_send_now");
        assert.deepStrictEqual(yield* sql`SELECT queued_id FROM kin_queued_sends`, []);
        for (const body of bodies) assert.deepStrictEqual(yield* said(group, body), []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a direct chat that is no longer just the two holds what waited", () =>
    Effect.gen(function* () {
      const { owner, direct, ben, priya, running, add, end, repo, orgId, sql, said, waiting } =
        yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "Just the two of us"));
      // Ben joins: the join's own transaction holds it, and the author's list says so.
      const bensSeat = KinMemberId.make("ben-in-direct");
      yield* repo.addMember({
        orgId,
        chatId: direct,
        memberId: bensSeat,
        principal: { _tag: "agent", agentId: ben },
        role: "member",
        joinedAt: at,
        leftAt: null,
        mutedUntil: null,
      });
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => one.state),
        ["held"],
      );
      yield* repo.leaveChat({ orgId, chatId: direct, memberId: bensSeat, leftAt: at });
      // Just the two again, and the next one waits; then a person is in it by another way:
      // delivery checks again, and holds it.
      queuedOf(yield* add(owner, direct, "The two of us again"));
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at)
        VALUES ('priya-in-direct', ${orgId}, ${direct}, 'person', ${priya.personId}, 'member', ${at})`;
      yield* end(run);
      assert.deepStrictEqual(yield* said(direct, "Just the two of us"), []);
      assert.deepStrictEqual(yield* said(direct, "The two of us again"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => one.state),
        ["held", "held"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a person who leaves never has a waiting message sent", () =>
    Effect.gen(function* () {
      const seeded = yield* seed;
      const { owner, direct, bens, ben, running, add, end, repo, memberOf, orgId, sql, said } =
        seeded;
      const first = yield* running(direct);
      const left = queuedOf(yield* add(owner, direct, "Sent by someone who left the chat"));
      const seat = yield* memberOf(direct, owner.personId);
      yield* repo.leaveChat({ orgId, chatId: direct, memberId: seat, leftAt: at });
      yield* end(first);
      assert.deepStrictEqual(yield* said(direct, "Sent by someone who left the chat"), []);
      assert.deepStrictEqual(
        yield* sql`SELECT state FROM kin_queued_sends WHERE queued_id = ${left.queuedId}`,
        [{ state: "removed" }],
      );
      // Leaving the company removes what they set to wait anywhere.
      const second = yield* running(bens, ben);
      const mine = queuedOf(yield* add(owner, bens, "The owner's, before removal"));
      yield* leaverChatOwn({
        orgId,
        gone: { personId: owner.personId, displayName: "Owner" },
        removedAt: 1,
      });
      yield* end(second);
      assert.deepStrictEqual(
        yield* sql`SELECT state FROM kin_queued_sends WHERE queued_id = ${mine.queuedId}`,
        [{ state: "removed" }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("removal cancels a draft even if the author is re-admitted before the run ends", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, repo, memberOf, orgId, said } = yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "Never revive these words"));
      const seat = yield* memberOf(direct, owner.personId);
      yield* repo.leaveChat({ orgId, chatId: direct, memberId: seat, leftAt: at });
      // Back in the same seat, before the run ends.
      yield* repo.addMember({
        orgId,
        chatId: direct,
        memberId: seat,
        principal: { _tag: "person", personId: owner.personId },
        role: "owner",
        joinedAt: at,
        leftAt: null,
        mutedUntil: null,
      });
      yield* end(run);
      assert.strictEqual(
        (yield* said(direct, "Never revive these words")).length,
        0,
        "a draft from a previous membership must never be posted",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an edit committed before a message's turn is what goes, never a stale copy", () =>
    Effect.gen(function* () {
      const { owner, direct, bens, ben, running, add, queue, queued, orgId, said } = yield* seed;
      const run = yield* running(direct);
      const bensRun = yield* running(bens, ben);
      queuedOf(yield* add(owner, direct, "Ada's, first"));
      const later = queuedOf(yield* add(owner, bens, "Ben's, as first typed"));
      const one = queuedOf(yield* add(owner, direct, "Sent now, one"));
      const two = queuedOf(yield* add(owner, direct, "Sent now, two as typed"));
      const edits: Array<Exit.Exit<unknown, unknown>> = [];
      const editOn =
        (body: string, chatId: KinChatId, queuedId: KinQueuedId, to: string) =>
        (message: KinMessage) =>
          message.body === body
            ? queued.edit([owner], { chatId, queuedId, body: to }).pipe(
                Effect.exit,
                Effect.map((exit) => void edits.push(exit)),
              )
            : Effect.void;
      // Send now reads what it sends in its own transaction.
      afterPosted = editOn("Sent now, one", direct, two.queuedId, "Two, edited");
      yield* queued.send([owner], { chatId: direct, queuedIds: [one.queuedId, two.queuedId] });
      const twoEdited = Exit.isSuccess(edits[0]!);
      assert.strictEqual((yield* said(direct, "Two, edited")).length, twoEdited ? 1 : 0);
      assert.strictEqual((yield* said(direct, "Sent now, two as typed")).length, twoEdited ? 0 : 1);
      // So does delivery, for each chat it sends in.
      edits.length = 0;
      afterPosted = editOn("Ada's, first", bens, later.queuedId, "Ben's, edited");
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* queue.finish({ orgId, wakeupId: bensRun, status: "completed" });
      yield* queued.deliverDue(orgId);
      assert.strictEqual(edits.length, 1);
      const edited = Exit.isSuccess(edits[0]!);
      assert.strictEqual((yield* said(bens, "Ben's, edited")).length, edited ? 1 : 0);
      assert.strictEqual((yield* said(bens, "Ben's, as first typed")).length, edited ? 0 : 1);
    }).pipe(Effect.ensuring(reset), Effect.provide(layer)),
  );

  it.effect("a Send now that delivery beats answers with the message delivery posted", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queue, queued, orgId, said } = yield* seed;
      const run = yield* running(direct);
      const first = queuedOf(yield* add(owner, direct, "Mine, sent now"));
      const raced = queuedOf(yield* add(owner, direct, "Raced by delivery"));
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      // Delivery runs the moment the first of them commits.
      afterPosted = (message) =>
        message.body === "Mine, sent now"
          ? queued.deliverDue(orgId).pipe(Effect.orDie)
          : Effect.void;
      const { messages } = yield* queued.send([owner], {
        chatId: direct,
        queuedIds: [first.queuedId, raced.queuedId],
      });
      const [mine] = yield* said(direct, "Mine, sent now");
      const [delivered, ...twice] = yield* said(direct, "Raced by delivery");
      assert.deepStrictEqual(twice, []);
      assert.deepStrictEqual(
        messages.map((message) => message.messageId),
        [mine?.messageId, delivered?.messageId],
      );
      // And once delivery has it, the same answer again.
      const again = yield* queued.send([owner], { chatId: direct, queuedIds: [raced.queuedId] });
      assert.deepStrictEqual(
        again.messages.map((message) => message.messageId),
        [delivered?.messageId],
      );
    }).pipe(Effect.ensuring(reset), Effect.provide(layer)),
  );

  it.effect("sending several at once sends all of them or none", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queued, said, waiting } = yield* seed;
      yield* running(direct);
      const fine = queuedOf(yield* add(owner, direct, "Would go"));
      const refused = queuedOf(
        yield* add(owner, direct, "Answers a message that isn't there", {
          replyTo: KinMessageId.make("no-such-message"),
        }),
      );
      assert.strictEqual(
        yield* reason(
          queued.send([owner], { chatId: direct, queuedIds: [fine.queuedId, refused.queuedId] }),
        ),
        "not_found",
      );
      assert.deepStrictEqual(yield* said(direct, "Would go"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => one.queuedId),
        [fine.queuedId, refused.queuedId],
      );
    }).pipe(Effect.provide(layer)),
  );

  // Folds in "an add already on its way when Stop lands": the add lands while Stop is under way.
  it.effect("after a Stop nothing sends by itself: an add from another device is held", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stopNow, queue, queued, orgId, said, waiting } =
        yield* seed;
      const run = yield* running(direct);
      // Stop is under way: held and marked, the provider not yet told.
      const typed: Array<string> = [];
      onInterrupt = add(owner, direct, "Typed on the phone while it stopped").pipe(
        Effect.map((result) => void typed.push(result._tag)),
        Effect.orDie,
      );
      assert.deepStrictEqual(yield* stopNow(run), { interrupted: true });
      onInterrupt = undefined;
      assert.deepStrictEqual(typed, ["queued"]);
      yield* queue.finish({ orgId, wakeupId: run, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      // The run is over, and Stop's mark still holds the lane.
      const stopped = yield* add(owner, direct, "Typed after it stopped");
      assert.strictEqual(stopped._tag, "queued");
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => [one.body, one.state]),
        [
          ["Typed on the phone while it stopped", "held"],
          ["Typed after it stopped", "held"],
        ],
      );
      assert.deepStrictEqual(yield* said(direct, "Typed on the phone while it stopped"), []);
      assert.deepStrictEqual(yield* said(direct, "Typed after it stopped"), []);
    }).pipe(Effect.ensuring(reset), Effect.provide(layer)),
  );

  it.effect("a Stop in a newer run still holds a draft due from the previous run", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stopNow, queue, queued, orgId, said, waiting } =
        yield* seed;
      const first = yield* running(direct);
      const body = "Wait for the first run";
      const kept = queuedOf(yield* add(owner, direct, body));
      yield* queue.finish({ orgId, wakeupId: first, status: "completed" });
      const next = yield* running(direct);
      assert.deepStrictEqual(yield* stopNow(next), { interrupted: true });
      yield* queue.finish({ orgId, wakeupId: next, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      assert.strictEqual((yield* said(direct, body)).length, 0);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((row) => [row.queuedId, row.state]),
        [[kept.queuedId, "held"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "a Stop holds what waited when the host restarts between a run's end and its sweep",
    () =>
      Effect.gen(function* () {
        const { owner, direct, running, add, stopNow, queue, orgId, said, waiting } = yield* seed;
        const first = yield* running(direct);
        const body = "Wait across a restart";
        const kept = queuedOf(yield* add(owner, direct, body));
        // The first run ends, and the host stops before its sweep runs.
        yield* queue.finish({ orgId, wakeupId: first, status: "completed" });
        yield* Effect.gen(function* () {
          const restarted = yield* Queued.KinQueuedSends;
          // The next run in this chat is stopped before recovery's sweep gets to the message.
          const next = yield* running(direct);
          yield* stopNow(next);
          yield* queue.finish({ orgId, wakeupId: next, status: "interrupted" });
          yield* restarted.deliverDue(orgId);
        }).pipe(Effect.provide(Layer.fresh(Queued.layer)));
        assert.strictEqual((yield* said(direct, body)).length, 0);
        assert.deepStrictEqual(
          (yield* waiting(owner, direct)).map((row) => [row.queuedId, row.state]),
          [[kept.queuedId, "held"]],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a Stop on a run that just ended holds what waited, though its sweep is late", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stopNow, queue, queued, orgId, said, waiting } =
        yield* seed;
      const run = yield* running(direct);
      const body = "Typed before the Stop";
      const kept = queuedOf(yield* add(owner, direct, body));
      // The run ends before the Stop is marked; its sweep hasn't run.
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      assert.deepStrictEqual(yield* stopNow(run), { interrupted: false });
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(yield* said(direct, body), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((row) => [row.queuedId, row.state]),
        [[kept.queuedId, "held"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a Stop on a turn a trouble holds holds what waited for it", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stopNow, queue, queued, orgId, sql, said, waiting } =
        yield* seed;
      const run = yield* running(direct);
      const body = "Typed before the trouble";
      const kept = queuedOf(yield* add(owner, direct, body));
      // Its start failed for a cause Kin waits out: the turn waits, held by that trouble.
      const holdUntil = (yield* Clock.currentTimeMillis) + 3_600_000;
      yield* queue.finish({ orgId, wakeupId: run, status: "failed", holdUntil });
      yield* sql`UPDATE kin_events SET held_by = 'trouble-1' WHERE org_id = ${orgId}`;
      assert.deepStrictEqual(yield* stopNow(run), { interrupted: true });
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(yield* said(direct, body), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((row) => [row.queuedId, row.state]),
        [[kept.queuedId, "held"]],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a quiet card's Stop holds what waited before it says Stopped", () =>
    Effect.gen(function* () {
      const seeded = yield* seed;
      const { owner, direct, ada, running, add, stop, fanOut, queue, queued, orgId, sql } = seeded;
      const { said, states, memberOf } = seeded;
      const run = yield* running(direct);
      const body = "Typed while it was quiet";
      queuedOf(yield* add(owner, direct, body));
      // The interrupt waits until the run has finished on its own.
      const reached = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<boolean>();
      const interrupt = fanOut.interrupt!;
      yield* stop.attach({
        ...fanOut,
        interrupt: (orgId, wakeupId, after) =>
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.andThen(interrupt(orgId, wakeupId, after)),
            Effect.tap((done) => Deferred.succeed(stopped, done)),
          ),
      });
      const tap: ActionTap = {
        orgId,
        personId: owner.personId,
        memberId: yield* memberOf(direct, owner.personId),
        now: 0,
        // The card's Stop never reads the card itself.
        widget: undefined as unknown as ActionTap["widget"],
      };
      const plan = {
        kind: "quiet_stop" as const,
        wakeupId: run,
        agentId: ada,
        askers: [owner.personId],
        ask: 1 as const,
      };
      const answer = yield* sql.withTransaction(runQuiet(tap, plan));
      assert.strictEqual(answer.title, "Stopped");
      // Once the card says so, what waited is already held.
      assert.deepStrictEqual(yield* states, [{ state: "held" }]);
      yield* Deferred.await(reached);
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* Deferred.succeed(go, undefined);
      assert.isFalse(yield* Deferred.await(stopped));
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(yield* said(direct, body), []);
      assert.deepStrictEqual(yield* states, [{ state: "held" }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a row that can't be read never stops a Stop, and is held with the rest", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stopNow, queue, queued, orgId, sql, said, states } =
        yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "Readable"));
      const broken = queuedOf(yield* add(owner, direct, "Stored wrong"));
      for (const { name } of yield* sql<{ name: string }>`SELECT name
        FROM pragma_table_info('kin_queued_sends') WHERE name LIKE '%_json'`)
        yield* sql`UPDATE kin_queued_sends SET ${sql.literal(name)} = 'not json'
          WHERE queued_id = ${broken.queuedId}`;
      // As the Stop reaches the provider, both are already held.
      const seen: Array<ReadonlyArray<{ state: string }>> = [];
      onInterrupt = states.pipe(
        Effect.map((rows) => void seen.push(rows)),
        Effect.orDie,
      );
      assert.deepStrictEqual(yield* stopNow(run), { interrupted: true });
      assert.deepStrictEqual(seen, [[{ state: "held" }, { state: "held" }]]);
      yield* queue.finish({ orgId, wakeupId: run, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(yield* said(direct, "Readable"), []);
      assert.deepStrictEqual(yield* states, [{ state: "held" }, { state: "held" }]);
    }).pipe(Effect.ensuring(reset), Effect.provide(layer)),
  );

  it.effect("a draft for an agent retired or taken out is held, never sent", () =>
    Effect.gen(function* () {
      const { owner, direct, ada, running, add, end, repo, memberOf, orgId, sql, said } =
        yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "For Ada, then she retired"));
      yield* sql`UPDATE kin_agents SET retired_at = 1 WHERE agent_id = ${ada}`;
      yield* end(run);
      assert.deepStrictEqual(yield* said(direct, "For Ada, then she retired"), []);
      yield* sql`UPDATE kin_agents SET retired_at = NULL WHERE agent_id = ${ada}`;
      const next = yield* running(direct);
      queuedOf(yield* add(owner, direct, "For Ada, then she left"));
      const seat = yield* memberOf(direct, ada);
      yield* repo.leaveChat({ orgId, chatId: direct, memberId: seat, leftAt: at });
      yield* end(next);
      assert.deepStrictEqual(yield* said(direct, "For Ada, then she left"), []);
      assert.deepStrictEqual(yield* sql`SELECT state FROM kin_queued_sends ORDER BY created_at`, [
        { state: "held" },
        { state: "held" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a draft for a paused agent is held, not left as a message nobody answers", () =>
    Effect.gen(function* () {
      const { owner, direct, ada, running, add, end, sql, said, waiting } = yield* seed;
      const run = yield* running(direct);
      queuedOf(yield* add(owner, direct, "While Ada is paused"));
      yield* sql`UPDATE kin_agents SET paused_at = 1 WHERE agent_id = ${ada}`;
      yield* end(run);
      assert.deepStrictEqual(yield* said(direct, "While Ada is paused"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => one.state),
        ["held"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a person's waiting messages go in the order typed, and are taken in that order", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, claim, sql } = yield* seed;
      const first = yield* running(direct);
      const bodies = [
        "Ordered one",
        "Ordered two",
        "Ordered three",
        "Ordered four",
        "Ordered five",
      ];
      for (const body of bodies) queuedOf(yield* add(owner, direct, body));
      yield* end(first);
      const sent = yield* sql<{ messageId: string; body: string }>`SELECT message_id AS "messageId",
          body FROM kin_messages WHERE chat_id = ${direct} AND body LIKE 'Ordered %' ORDER BY seq`;
      assert.deepStrictEqual(
        sent.map((row) => row.body),
        bodies,
      );
      // Posted in one step, at one time: the turn reads them as the chat shows them.
      const next = yield* claim();
      assert.deepStrictEqual(
        eventMessages(next.events),
        sent.map((row) => row.messageId),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("none overtakes one held: behind a refused message the rest are held too", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, end, said, waiting } = yield* seed;
      const first = yield* running(direct);
      queuedOf(yield* add(owner, direct, "Goes first"));
      queuedOf(
        yield* add(owner, direct, "Refused, its reply is gone", {
          replyTo: KinMessageId.make("no-such-message"),
        }),
      );
      queuedOf(yield* add(owner, direct, "Typed after it"));
      yield* end(first);
      assert.strictEqual((yield* said(direct, "Goes first")).length, 1);
      assert.deepStrictEqual(yield* said(direct, "Typed after it"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, direct)).map((one) => [one.body, one.state]),
        [
          ["Refused, its reply is gone", "held"],
          ["Typed after it", "held"],
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("one chat's waiting messages that fail to go never stop another's", () =>
    Effect.gen(function* () {
      const { owner, direct, bens, ben, running, add, queue, queued, orgId, sql, said } =
        yield* seed;
      const run = yield* running(direct);
      const bensRun = yield* running(bens, ben);
      const broken = queuedOf(yield* add(owner, direct, "Stored wrong"));
      // Typed later, so it is swept after the one that fails.
      yield* TestClock.adjust("1 second");
      queuedOf(yield* add(owner, bens, "Ben's goes anyway"));
      yield* sql`UPDATE kin_queued_sends SET after_json = 'not a list'
        WHERE queued_id = ${broken.queuedId}`;
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* queue.finish({ orgId, wakeupId: bensRun, status: "completed" });
      yield* queued.deliverDue(orgId).pipe(Effect.ignore);
      assert.strictEqual((yield* said(bens, "Ben's goes anyway")).length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a row that can't be read fails each request with a reason, never its words", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queued, sql } = yield* seed;
      yield* running(direct);
      const clientMessageId = "typed-unreadable";
      const row = queuedOf(yield* add(owner, direct, "Stored wrong", { clientMessageId }));
      // Readable JSON that isn't a reference: a parse error would quote it.
      yield* sql`UPDATE kin_queued_sends SET refs_json = '[{"_tag":"private invented words"}]'
        WHERE queued_id = ${row.queuedId}`;
      const target = { chatId: direct, queuedId: row.queuedId };
      const failures = [
        yield* queued.subscribe([owner], { chatId: direct }).pipe(Stream.runHead, Effect.flip),
        yield* queued.edit([owner], { ...target, body: "Edited" }).pipe(Effect.flip),
        yield* queued
          .send([owner], { chatId: direct, queuedIds: [row.queuedId] })
          .pipe(Effect.flip),
        yield* add(owner, direct, "Stored wrong", { clientMessageId }).pipe(Effect.flip),
      ];
      for (const failure of failures)
        assert.deepInclude(failure, { _tag: "PersistenceDecodeError", issue: "unreadable_row" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a message sent or removed keeps no words here, and no log names one", () =>
    Effect.gen(function* () {
      const { owner, direct, ask, claim, add, queue, queued, orgId, sql } = yield* seed;
      const question = yield* ask(direct, "An invented question");
      const run = (yield* claim()).wakeupId;
      const sent = queuedOf(
        yield* add(owner, direct, "Sent, its words kept only in the chat", {
          replyTo: question.messageId,
        }),
      );
      const removed = queuedOf(yield* add(owner, direct, "Removed, its words gone"));
      yield* queued.remove([owner], { chatId: direct, queuedId: removed.queuedId });
      const refused = queuedOf(
        yield* add(owner, direct, "Refused at delivery", {
          replyTo: KinMessageId.make("no-such-message"),
        }),
      );
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      const lines: Array<string> = [];
      yield* queued
        .deliverDue(orgId)
        .pipe(
          Effect.provide(
            Logger.layer(
              [Logger.make((options) => void lines.push(JSON.stringify(options.message)))],
              { mergeWithExisting: false },
            ),
          ),
        );
      assert.deepStrictEqual(
        yield* sql`SELECT queued_id AS "queuedId", state, body, refs_json AS refs,
            reply_to AS "replyTo", message_id IS NOT NULL AS receipt
          FROM kin_queued_sends WHERE state IN ('sent', 'removed') ORDER BY created_at, rowid`,
        [
          {
            queuedId: sent.queuedId,
            state: "sent",
            body: "",
            refs: null,
            replyTo: null,
            receipt: 1,
          },
          {
            queuedId: removed.queuedId,
            state: "removed",
            body: "",
            refs: null,
            replyTo: null,
            receipt: 0,
          },
        ],
      );
      assert.isTrue(lines.length > 0);
      assert.isFalse(lines.some((line) => line.includes(refused.queuedId)));
    }).pipe(Effect.provide(layer)),
  );
  it.effect("review probe: company pause holds a due row before the sweep", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, stop, queue, queued, orgId, said, states } = yield* seed;
      // Pause commits normally, without requiring a real provider in this fixture.
      yield* stop.attach({
        pause: () => Effect.void,
        resume: () => Effect.void,
        told: queued.told,
      });
      const run = yield* running(direct);
      const body = "Fixture draft behind a finished run";
      queuedOf(yield* add(owner, direct, body));
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      assert.isTrue((yield* stop.pause([owner], { orgId })).paused);
      const atPause = yield* states;
      yield* queued.deliverDue(orgId);
      yield* Effect.all([states, said(direct, body)]).pipe(
        Effect.map(([afterSweep, posted]) =>
          assert.deepStrictEqual(
            { atPause, afterSweep, posts: posted.length },
            { atPause: [{ state: "held" }], afterSweep: [{ state: "held" }], posts: 0 },
          ),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("review probe: Stop racing a silent timeout still holds its draft", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queue, queued, orgId, stopNow, said, states } =
        yield* seed;
      const run = yield* running(direct);
      const body = "Fixture draft racing Stop and timeout";
      queuedOf(yield* add(owner, direct, body));
      // Timeout commits first, but its asynchronous queue sweep has not run.
      yield* queue.finish({ orgId, wakeupId: run, status: "timed_out" });
      yield* stopNow(run);
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(
        { states: yield* states, posts: (yield* said(direct, body)).length },
        { states: [{ state: "held" }], posts: 0 },
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("review probe: clear chat does not post the unsent draft afterward", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, chats, queue, queued, orgId, said } = yield* seed;
      const run = yield* running(direct);
      const body = "Fixture draft before clearing the chat";
      queuedOf(yield* add(owner, direct, body));
      yield* chats.clear([owner], { chatId: direct });
      yield* queue.finish({ orgId, wakeupId: run, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      assert.strictEqual((yield* said(direct, body)).length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("review probe: taking the agent out holds the waiting row in that transaction", () =>
    Effect.gen(function* () {
      const { ada, owner, direct, running, add, repo, orgId, memberOf, states } = yield* seed;
      yield* running(direct);
      queuedOf(yield* add(owner, direct, "Fixture draft before the agent leaves"));
      const seat = yield* memberOf(direct, ada);
      yield* repo.leaveChat({ orgId, chatId: direct, memberId: seat, leftAt: at });
      assert.deepStrictEqual(yield* states, [{ state: "held" }]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("kin.queued requests", () => {
  it.effect("a failed request logs its operation and a reason code, and nothing else", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const logged = Logger.layer(
        [Logger.formatJson.pipe(Logger.map((line) => void lines.push(line)))],
        { mergeWithExisting: false },
      );
      const words = "private invented words by priya";
      const database = new PersistenceSqlError({
        operation: "KinQueuedSends.cohort",
        detail: words,
        cause: new Error(words),
      });
      const refusal = new KinChatError({ reason: "needs_send_now", message: "Send it now." });
      const request = queuedRequest("kin.queued.add");
      const subscription = queuedSubscription("kin.queued.subscribe");
      const failures = yield* Effect.all([
        request(Effect.fail(database)).pipe(Effect.flip),
        request(Effect.die(new Error(words))).pipe(Effect.flip),
        subscription(Stream.fail(database)).pipe(Stream.runDrain, Effect.flip),
        subscription(Stream.die(new Error(words))).pipe(Stream.runDrain, Effect.flip),
        // A person's own refusal is theirs, as it was: not logged, not changed.
        request(Effect.fail(refusal)).pipe(Effect.flip),
      ]).pipe(Effect.provide(logged));
      assert.deepStrictEqual(
        failures.map((failure) => failure.reason),
        ["unavailable", "unavailable", "unavailable", "unavailable", "needs_send_now"],
      );
      assert.deepStrictEqual(
        lines.map((line) => {
          const { message } = JSON.parse(line) as { message: [string, unknown] };
          return message;
        }),
        [
          [
            "Kin waiting-message request failed.",
            { operation: "kin.queued.add", reason: "database" },
          ],
          [
            "Kin waiting-message request failed.",
            { operation: "kin.queued.add", reason: "defect" },
          ],
          [
            "Kin waiting-message request failed.",
            { operation: "kin.queued.subscribe", reason: "database" },
          ],
          [
            "Kin waiting-message request failed.",
            { operation: "kin.queued.subscribe", reason: "defect" },
          ],
        ],
      );
      for (const line of lines) assert.notInclude(line, "priya");
    }),
  );
});

describe("WakeupRunner", () => {
  it.effect("sends what waited beside a wake-up's end and recovery, never holding either", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const started = yield* Queue.unbounded<void>();
      const release = yield* Deferred.make<void>();
      // A sweep that is slow, then fails: neither a run nor recovery waits for it or fails by it.
      const recorded = Layer.mock(Queued.KinQueuedSends)({
        deliverDue: (orgId) =>
          Effect.sync(() => void asked.push(orgId)).pipe(
            Effect.andThen(Queue.offer(started, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("an invented failure")),
          ),
      });
      yield* Effect.gen(function* () {
        yield* Runner.seed;
        yield* Runner.wake("queued-run", "owner-chat");
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(yield* sql`SELECT status FROM kin_wakeups`, [
          { status: "completed" },
        ]);
        yield* Queue.take(started);
        yield* (yield* WakeupRunner.WakeupRunner).recover;
        yield* Queue.take(started);
        assert.deepStrictEqual(asked, [Runner.orgId, Runner.orgId]);
        yield* Deferred.succeed(release, undefined);
      }).pipe(Effect.provide(Runner.harnessWith({}, recorded)));
    }).pipe(provideDeterministicTestRuntime),
  );
});
