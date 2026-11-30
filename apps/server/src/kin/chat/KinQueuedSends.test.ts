import { assert, describe, it } from "@effect/vitest";
import {
  KIN_TEAM_ROOM_TEAM_ID,
  KinAgentId,
  KinChatId,
  KinMemberId,
  KinMessageId,
  type KinOrgId,
  KinPersonId,
  KinWakeupId,
  type KinQueuedId,
  ThreadId,
  type KinEvent,
  type KinMessage,
  type KinQueuedAddInput,
  type KinQueuedAddResult,
} from "@t3tools/contracts";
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

import { provideDeterministicTestRuntime } from "../../orchestration-v2/testkit/DeterministicRuntime.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ChatWake from "../lead/ChatWake.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as KinStop from "../lead/KinStop.ts";
import * as WakeupRunner from "../lead/WakeupRunner.ts";
import * as Runner from "../lead/WakeupRunner.testkit.ts";
import { leaverChatOwn } from "../people/leaver.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as Presence from "../reply/KinPresence.ts";
import * as Hub from "./KinChatHub.ts";
import * as Repository from "./KinChatRepository.ts";
import * as Service from "./KinChatService.ts";
import * as Groups from "./KinGroups.ts";
import * as Identity from "./KinIdentity.ts";
import * as Queued from "./KinQueuedSends.ts";
import * as RefreshHub from "./KinRefreshHub.ts";
import { KinRefreshObserver as RefreshObserver } from "./KinRefreshHub.ts";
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
const layer = Queued.layer.pipe(Layer.provideMerge(chatLayer));
/** While set, the wake listener takes no posted message until it opens. */
let wakeGate: Deferred.Deferred<void> | undefined;
const FULL = "Up to 5 can wait. Send one now or remove one.";

/** The owner, Ada (a lead with her direct chat), Priya, and a group of all three. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* Repository.KinChatRepository;
  const chats = yield* Service.KinChatService;
  const groups = yield* Groups.KinGroups;
  const identity = yield* Identity.KinIdentity;
  const queue = yield* KinEventQueue.KinEventQueue;
  const hub = yield* Hub.KinChatHub;
  const queued = yield* Queued.KinQueuedSends;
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
  // Ben, a second lead, in no chat but his own until a test adds him.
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
  /** Claims what is queued for Ada, as her runner would; the wake-up stays running. */
  const claim = Effect.fn("test.claim")(function* () {
    const wakeupId = KinWakeupId.make(`wakeup-${++counter}`);
    yield* TestClock.adjust("2 seconds");
    const events = yield* Effect.scoped(queue.claim({ orgId, agentId: ada, wakeupId, model: "t" }));
    return { wakeupId, events };
  });
  /** A run Ada has going in this chat, about the owner's question there. */
  const running = Effect.fn("test.running")(function* (chatId: KinChatId) {
    yield* ask(chatId);
    return (yield* claim()).wakeupId;
  });
  const end = Effect.fn("test.end")(function* (
    wakeupId: KinWakeupId,
    status: "completed" | "timed_out" | "interrupted" = "completed",
  ) {
    yield* queue.finish({ orgId, wakeupId, status });
    yield* queued.deliverDue(orgId);
    yield* settle;
  });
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
  /** An agent's member id in the chat, for mentions and removal. */
  const agentMember = Effect.fn("test.agentMember")(function* (chatId: KinChatId, agentId: string) {
    const [row] = yield* sql<{ memberId: string }>`SELECT member_id AS "memberId"
      FROM kin_chat_members WHERE chat_id = ${chatId} AND agent_id = ${agentId} AND left_at IS NULL`;
    return KinMemberId.make(row!.memberId);
  });
  /** Messages in the chat with this body: what a person would read there. */
  const said = (chatId: KinChatId, body: string) =>
    sql<{ messageId: string }>`SELECT message_id AS "messageId" FROM kin_messages
      WHERE chat_id = ${chatId} AND body = ${body} ORDER BY seq`;
  return {
    sql,
    chats,
    groups,
    queue,
    queued,
    owner,
    orgId,
    ada,
    ben,
    agentMember,
    priya,
    direct,
    group,
    settle,
    ask,
    claim,
    running,
    end,
    add,
    waiting,
    said,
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
/** KinStop's own mark on what a run it stops held, made before the interrupt goes out. */
const stopMark = (sql: SqlClient.SqlClient, orgId: KinOrgId, wakeupId: KinWakeupId) =>
  Effect.gen(function* () {
    const queued = yield* Queued.KinQueuedSends;
    return yield* KinStop.markPersonStopped(sql, Option.some(queued), {
      orgId,
      wakeupId,
      unabortedOnly: false,
    });
  });
const eventMessages = (events: ReadonlyArray<KinEvent>) =>
  events.flatMap((event) => (event._tag === "chat.message" ? [event.messageId] : []));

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
      const { owner, priya, group, running, add, queue, queued, orgId, sql, said, waiting } =
        yield* seed;
      const first = yield* running(group);
      const row = queuedOf(yield* add(owner, group, "Held after Stop"));
      // KinStop's own mark on what the stopped run held, before the run ends interrupted.
      yield* sql`UPDATE kin_events SET state = 'done', json = json_set(json, '$._personStopped', 1)
        WHERE org_id = ${orgId} AND wakeup_id = ${first} AND state = 'claimed'`;
      yield* queue.finish({ orgId, wakeupId: first, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      yield* queued.deliverDue(orgId);
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => [one.queuedId, one.state]),
        [[row.queuedId, "held"]],
      );
      assert.deepStrictEqual(yield* said(group, "Held after Stop"), []);
      const input = { chatId: group, queuedIds: [row.queuedId] };
      assert.strictEqual(yield* reason(queued.send([priya], input)), "not_found");
      const { messages } = yield* queued.send([owner], input);
      assert.deepStrictEqual(
        messages.map((message) => [message.chatId, message.body]),
        [[group, "Held after Stop"]],
      );
      assert.deepStrictEqual(yield* waiting(owner, group), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("only the author can list, edit, remove or send", () =>
    Effect.gen(function* () {
      const { owner, priya, group, running, add, queued, waiting } = yield* seed;
      yield* running(group);
      // The owner's list, live: it shows the add once its first read is out.
      const first = yield* Deferred.make<void>();
      const live = yield* queued.subscribe([owner], { chatId: group }).pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(first);
      const mine = queuedOf(yield* add(owner, group, "The owner's own"));
      const lists = yield* Fiber.join(live);
      assert.deepStrictEqual(
        Array.from(lists, (list) => list.queued.map((one) => one.body)),
        [[], ["The owner's own"]],
      );
      const theirs = queuedOf(yield* add(priya, group, "Priya's own"));
      assert.deepStrictEqual(
        (yield* waiting(priya, group)).map((one) => one.queuedId),
        [theirs.queuedId],
      );
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => one.queuedId),
        [mine.queuedId],
      );
      const target = { chatId: group, queuedId: mine.queuedId };
      assert.strictEqual(
        yield* reason(queued.edit([priya], { ...target, body: "x" })),
        "not_found",
      );
      assert.strictEqual(yield* reason(queued.remove([priya], target)), "not_found");
      assert.strictEqual(
        yield* reason(queued.send([priya], { chatId: group, queuedIds: [mine.queuedId] })),
        "not_found",
      );
      assert.strictEqual(
        yield* reason(queued.remove([owner], { chatId: group, queuedId: theirs.queuedId })),
        "not_found",
      );
      const edited = yield* queued.edit([owner], { ...target, body: "The owner's, edited" });
      assert.strictEqual(edited.body, "The owner's, edited");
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

  it.effect("a person who leaves never has a waiting message sent", () =>
    Effect.gen(function* () {
      const { owner, priya, group, running, add, end, groups, orgId, sql, said } = yield* seed;
      const first = yield* running(group);
      const left = queuedOf(yield* add(priya, group, "Sent by someone who left the chat"));
      const [member] = yield* sql<{ memberId: string }>`SELECT member_id AS "memberId"
        FROM kin_chat_members WHERE chat_id = ${group} AND person_id = ${priya.personId}`;
      yield* groups.removeMember([owner], {
        chatId: group,
        memberId: KinMemberId.make(member!.memberId),
      });
      yield* end(first);
      assert.deepStrictEqual(yield* said(group, "Sent by someone who left the chat"), []);
      assert.deepStrictEqual(
        yield* sql`SELECT state FROM kin_queued_sends WHERE queued_id = ${left.queuedId}`,
        [{ state: "removed" }],
      );
      // Leaving the company removes what they set to wait anywhere.
      const second = yield* running(group);
      const mine = queuedOf(yield* add(owner, group, "The owner's, before removal"));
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
      const { owner, priya, group, running, add, end, groups, said } = yield* seed;
      const run = yield* running(group);
      queuedOf(yield* add(priya, group, "Never revive these words"));
      const { members } = yield* groups.members([owner], { chatId: group });
      const member = members.find(
        (row) => row.principal._tag === "person" && row.principal.personId === priya.personId,
      )!;
      yield* groups.removeMember([owner], { chatId: group, memberId: member.memberId });
      const rejoined = yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "person", personId: priya.personId },
      });
      assert.strictEqual(rejoined.memberId, member.memberId);
      yield* end(run);
      assert.strictEqual(
        (yield* said(group, "Never revive these words")).length,
        0,
        "a draft from a previous membership must never be posted",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a group's deletion ends its held drafts, words and all, and tells their author", () =>
    Effect.gen(function* () {
      const { owner, priya, group, running, add, queue, queued, groups, orgId, sql } = yield* seed;
      const run = yield* running(group);
      const held = queuedOf(yield* add(priya, group, "Held, then the group went"));
      yield* stopMark(sql, orgId, run);
      yield* queue.finish({ orgId, wakeupId: run, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      const first = yield* Deferred.make<void>();
      const live = yield* queued.subscribe([priya], { chatId: group }).pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(first);
      yield* groups.remove([owner], { chatId: group });
      assert.deepStrictEqual(
        yield* sql`SELECT state, body, mentions_json AS mentions FROM kin_queued_sends
          WHERE queued_id = ${held.queuedId}`,
        [{ state: "removed", body: "", mentions: "[]" }],
      );
      const lists = yield* Fiber.join(live);
      assert.deepStrictEqual(
        Array.from(lists, (list) => list.queued.map((one) => one.state)),
        [["held"], []],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an edit committed before a message's turn is what goes, never a stale copy", () =>
    Effect.gen(function* () {
      const { owner, priya, group, running, add, queue, queued, orgId, said } = yield* seed;
      const run = yield* running(group);
      queuedOf(yield* add(owner, group, "The owner's, first"));
      const later = queuedOf(yield* add(priya, group, "Priya's, as first typed"));
      const one = queuedOf(yield* add(owner, group, "Sent now, one"));
      const two = queuedOf(yield* add(owner, group, "Sent now, two as typed"));
      const edits: Array<Exit.Exit<unknown, unknown>> = [];
      const editOn =
        (body: string, who: Identity.PersonIdentity, queuedId: KinQueuedId, to: string) =>
        (message: KinMessage) =>
          message.body === body
            ? queued.edit([who], { chatId: group, queuedId, body: to }).pipe(
                Effect.exit,
                Effect.map((exit) => void edits.push(exit)),
              )
            : Effect.void;
      // Send now reads what it sends in its own transaction.
      afterPosted = editOn("Sent now, one", owner, two.queuedId, "Two, edited");
      yield* queued.send([owner], { chatId: group, queuedIds: [one.queuedId, two.queuedId] });
      const twoEdited = Exit.isSuccess(edits[0]!);
      assert.strictEqual((yield* said(group, "Two, edited")).length, twoEdited ? 1 : 0);
      assert.strictEqual((yield* said(group, "Sent now, two as typed")).length, twoEdited ? 0 : 1);
      // So does delivery, for each message it sends.
      edits.length = 0;
      afterPosted = editOn("The owner's, first", priya, later.queuedId, "Priya's, edited");
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* queued.deliverDue(orgId);
      assert.strictEqual(edits.length, 1);
      const edited = Exit.isSuccess(edits[0]!);
      assert.strictEqual((yield* said(group, "Priya's, edited")).length, edited ? 1 : 0);
      assert.strictEqual((yield* said(group, "Priya's, as first typed")).length, edited ? 0 : 1);
    }).pipe(Effect.ensuring(Effect.sync(() => (afterPosted = undefined))), Effect.provide(layer)),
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
    }).pipe(Effect.ensuring(Effect.sync(() => (afterPosted = undefined))), Effect.provide(layer)),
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

  it.effect("after a Stop nothing sends by itself: an add from another device is held", () =>
    Effect.gen(function* () {
      const { owner, group, running, add, queue, queued, orgId, sql, said, waiting } = yield* seed;
      const run = yield* running(group);
      // Stop has marked the run, and its interrupt is still on the way.
      yield* stopMark(sql, orgId, run);
      const stopping = yield* add(owner, group, "Typed on the phone while it stopped");
      assert.strictEqual(stopping._tag, "queued");
      yield* queue.finish({ orgId, wakeupId: run, status: "interrupted" });
      yield* queued.deliverDue(orgId);
      // The run is over, and Stop's mark still holds the lane.
      const stopped = yield* add(owner, group, "Typed after it stopped");
      assert.strictEqual(stopped._tag, "queued");
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => [one.body, one.state]),
        [
          ["Typed on the phone while it stopped", "held"],
          ["Typed after it stopped", "held"],
        ],
      );
      assert.deepStrictEqual(yield* said(group, "Typed on the phone while it stopped"), []);
      assert.deepStrictEqual(yield* said(group, "Typed after it stopped"), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an add already on its way when Stop lands is held", () =>
    Effect.gen(function* () {
      const { owner, group, running, add, orgId, sql, said, waiting } = yield* seed;
      const run = yield* running(group);
      const marked = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const stop = yield* sql
        .withTransaction(
          stopMark(sql, orgId, run).pipe(
            Effect.andThen(Deferred.succeed(marked, undefined)),
            Effect.andThen(Deferred.await(go)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(marked);
      const adding = yield* add(owner, group, "On its way as Stop landed").pipe(Effect.forkChild);
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.join(stop);
      assert.strictEqual((yield* Fiber.join(adding))._tag, "queued");
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => one.state),
        ["held"],
      );
      assert.deepStrictEqual(yield* said(group, "On its way as Stop landed"), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a Stop in a newer run still holds a draft due from the previous run", () =>
    Effect.gen(function* () {
      const { owner, direct, running, add, queue, queued, orgId, said, waiting, sql } = yield* seed;
      const first = yield* running(direct);
      const body = "Wait for the first run";
      const kept = queuedOf(yield* add(owner, direct, body));
      yield* queue.finish({ orgId, wakeupId: first, status: "completed" });
      const next = yield* running(direct);
      yield* stopMark(sql, orgId, next);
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
        const { owner, direct, running, add, queue, orgId, said, waiting, sql } = yield* seed;
        const first = yield* running(direct);
        const body = "Wait across a restart";
        const kept = queuedOf(yield* add(owner, direct, body));
        // The first run ends, and the host stops before its sweep runs.
        yield* queue.finish({ orgId, wakeupId: first, status: "completed" });
        yield* Effect.gen(function* () {
          const restarted = yield* Queued.KinQueuedSends;
          // The next run in this chat is stopped before recovery's sweep gets to the message.
          const next = yield* running(direct);
          yield* stopMark(sql, orgId, next);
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

  it.effect("a draft for an agent retired or taken out is held, never sent to another", () =>
    Effect.gen(function* () {
      const seeded = yield* seed;
      const { owner, group, ben, ada, running, add, end, groups, agentMember, sql, said } = seeded;
      const { waiting } = seeded;
      yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "agent", agentId: ben },
      });
      const run = yield* running(group);
      const adas = yield* agentMember(group, ada);
      queuedOf(yield* add(owner, group, "For Ada alone", { mentions: [adas] }));
      queuedOf(yield* add(owner, group, "For Ada, then she left", { mentions: [adas] }));
      yield* sql`UPDATE kin_agents SET retired_at = 1 WHERE agent_id = ${ada}`;
      yield* end(run);
      assert.deepStrictEqual(yield* said(group, "For Ada alone"), []);
      yield* sql`UPDATE kin_agents SET retired_at = NULL WHERE agent_id = ${ada}`;
      yield* groups.removeMember([owner], { chatId: group, memberId: adas });
      yield* end(run);
      assert.deepStrictEqual(yield* said(group, "For Ada, then she left"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => one.state),
        ["held", "held"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a draft kept for the chat's lead is held once another leads it", () =>
    Effect.gen(function* () {
      const { owner, group, ben, running, add, end, groups, said, waiting } = yield* seed;
      yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "agent", agentId: ben },
      });
      const run = yield* running(group);
      queuedOf(yield* add(owner, group, "For whoever led when I typed"));
      yield* groups.setLead([owner], { chatId: group, agentId: ben });
      yield* end(run);
      assert.deepStrictEqual(yield* said(group, "For whoever led when I typed"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => one.state),
        ["held"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("changing a draft's words never changes whom it is for", () =>
    Effect.gen(function* () {
      const seeded = yield* seed;
      const { owner, group, ada, ben, running, add, end, groups, queued, agentMember } = seeded;
      const { said, waiting } = seeded;
      yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "agent", agentId: ben },
      });
      const run = yield* running(group);
      const kept = queuedOf(yield* add(owner, group, "For the lead I saw"));
      yield* groups.setLead([owner], { chatId: group, agentId: ben });
      // Only the words change, with or without its (unchanged) mentions: still Ada's, and held.
      const target = { chatId: group, queuedId: kept.queuedId };
      const reworded = yield* queued.edit([owner], { ...target, body: "Reworded for Ada" });
      assert.deepStrictEqual([reworded.forAgentIds, reworded.state], [[ada], "held"]);
      const same = yield* queued.edit([owner], { ...target, body: "Reworded", mentions: [] });
      assert.deepStrictEqual([same.forAgentIds, same.state], [[ada], "held"]);
      yield* end(run);
      assert.deepStrictEqual(yield* said(group, "Reworded"), []);
      assert.deepStrictEqual(
        (yield* waiting(owner, group)).map((one) => [one.forAgentIds, one.state]),
        [[[ada], "held"]],
      );
      // Naming someone is the author changing whom it is for: that is recomputed.
      const bens = yield* agentMember(group, ben);
      const named = yield* queued.edit([owner], { ...target, body: "For Ben", mentions: [bens] });
      assert.deepStrictEqual(named.forAgentIds, [ben]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a waiting Team-room message is kept for the agents the room would talk it over", () =>
    Effect.gen(function* () {
      const { owner, group, ada, ben, running, add, end, groups, queued, sql, said } = yield* seed;
      yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "agent", agentId: ben },
      });
      yield* sql`UPDATE kin_chats SET kind = 'team_group', team_id = ${KIN_TEAM_ROOM_TEAM_ID}
        WHERE chat_id = ${group}`;
      const run = yield* running(group);
      // Naming both leads in the room makes it theirs to talk over, as sending it now would.
      const talk = queuedOf(yield* add(owner, group, "Ada and Ben: settle the invented date"));
      assert.deepStrictEqual(talk.forAgentIds, [ada, ben]);
      // Kept for Ada alone, then reworded to name both: held, never a discussion it wasn't.
      const alone = queuedOf(yield* add(owner, group, "Ada, check the invented list"));
      assert.deepStrictEqual(alone.forAgentIds, [ada]);
      const reworded = yield* queued.edit([owner], {
        chatId: group,
        queuedId: alone.queuedId,
        body: "Ada and Ben, check the invented list",
      });
      assert.deepStrictEqual([reworded.forAgentIds, reworded.state], [[ada], "held"]);
      yield* end(run);
      assert.lengthOf(yield* said(group, "Ada and Ben: settle the invented date"), 1);
      assert.deepStrictEqual(yield* said(group, "Ada and Ben, check the invented list"), []);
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

  it.effect("the wake-up a sent draft starts is for the agent it was kept for", () =>
    Effect.gen(function* () {
      const { owner, group, ben, ada, running, add, queue, queued, groups, orgId, sql, settle } =
        yield* seed;
      yield* groups.addMember([owner], {
        chatId: group,
        principal: { _tag: "agent", agentId: ben },
      });
      const run = yield* running(group);
      queuedOf(yield* add(owner, group, "For the lead I saw"));
      // The lead changes after the message commits and before its wake-up is made.
      wakeGate = yield* Deferred.make<void>();
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* queued.deliverDue(orgId);
      yield* groups.setLead([owner], { chatId: group, agentId: ben });
      yield* Deferred.succeed(wakeGate, undefined);
      wakeGate = undefined;
      yield* settle;
      assert.deepStrictEqual(
        yield* sql`SELECT e.agent_id AS "agentId" FROM kin_events e JOIN kin_messages m
          ON m.message_id = json_extract(e.json, '$.messageId')
          WHERE m.body = 'For the lead I saw'`,
        [{ agentId: ada }],
      );
    }).pipe(Effect.ensuring(Effect.sync(() => (wakeGate = undefined))), Effect.provide(layer)),
  );

  it.effect(
    "a co-owner moved out of the Team room loses their list, its edits and its replays",
    () =>
      Effect.gen(function* () {
        const { priya, group, running, add, queued, sql, orgId } = yield* seed;
        yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = ${priya.personId}`;
        yield* sql`UPDATE kin_chats SET team_id = ${KIN_TEAM_ROOM_TEAM_ID} WHERE chat_id = ${group}`;
        yield* running(group);
        const kept = queuedOf(yield* add(priya, group, "Kept while a co-owner"));
        const sent = queuedOf(
          yield* add(priya, group, "Sent while a co-owner", { clientMessageId: "typed-sent" }),
        );
        yield* queued.send([priya], { chatId: group, queuedIds: [sent.queuedId] });
        const first = yield* Deferred.make<void>();
        const live = yield* queued.subscribe([priya], { chatId: group }).pipe(
          Stream.tap(() => Deferred.succeed(first, undefined)),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(first);
        // Made a member again: their row in the room stays, and the room's read rule says no.
        yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = ${priya.personId}`;
        yield* (yield* RefreshObserver).touch(orgId, "people");
        const target = { chatId: group, queuedId: kept.queuedId };
        assert.strictEqual(
          yield* reason(queued.edit([priya], { ...target, body: "x" })),
          "not_found",
        );
        assert.strictEqual(yield* reason(queued.remove([priya], target)), "not_found");
        assert.strictEqual(
          yield* reason(queued.send([priya], { chatId: group, queuedIds: [sent.queuedId] })),
          "not_found",
        );
        assert.strictEqual(
          yield* reason(
            queued.add([priya], { chatId: group, body: "again", clientMessageId: "typed-sent" }),
          ),
          "not_found",
        );
        assert.strictEqual(
          yield* reason(queued.subscribe([priya], { chatId: group }).pipe(Stream.runHead)),
          "not_found",
        );
        // The list already open clears and ends.
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(
          Array.from(yield* Fiber.join(live), (list) => list.queued.map((one) => one.body)),
          [["Kept while a co-owner"], []],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "a receipt answers as the chat's history does after its author leaves and rejoins",
    () =>
      Effect.gen(function* () {
        const { owner, priya, group, running, add, queued, groups, chats, said } = yield* seed;
        const atOnce = "typed-at-once";
        assert.strictEqual(
          (yield* add(priya, group, "Sent at once", { clientMessageId: atOnce }))._tag,
          "sent",
        );
        yield* running(group);
        const waited = "typed-to-wait";
        const row = queuedOf(
          yield* add(priya, group, "Sent after waiting", { clientMessageId: waited }),
        );
        const ids = { chatId: group, queuedIds: [row.queuedId] };
        yield* queued.send([priya], ids);
        // A member still: the receipt is the message.
        assert.lengthOf((yield* queued.send([priya], ids)).messages, 1);
        const { members } = yield* groups.members([owner], { chatId: group });
        const member = members.find(
          (one) => one.principal._tag === "person" && one.principal.personId === priya.personId,
        )!;
        yield* groups.removeMember([owner], { chatId: group, memberId: member.memberId });
        yield* groups.addMember([owner], {
          chatId: group,
          principal: { _tag: "person", personId: priya.personId },
        });
        // Back, with the same member id, from a later place: the chat's own resend finds nothing.
        const resend = { chatId: group, clientMessageId: waited, body: "Sent after waiting" };
        assert.strictEqual(yield* reason(chats.send(priya, resend)), "not_found");
        // Nor does any replay here.
        assert.strictEqual(yield* reason(queued.send([priya], ids)), "not_found");
        assert.strictEqual(
          yield* reason(add(priya, group, "Sent after waiting", { clientMessageId: waited })),
          "not_found",
        );
        assert.strictEqual(
          yield* reason(add(priya, group, "Sent at once", { clientMessageId: atOnce })),
          "not_found",
        );
        assert.lengthOf(yield* said(group, "Sent after waiting"), 1);
        assert.lengthOf(yield* said(group, "Sent at once"), 1);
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

  it.effect("one author's messages that fail to go never stop another's", () =>
    Effect.gen(function* () {
      const { owner, priya, group, running, add, queue, queued, orgId, sql, said } = yield* seed;
      const run = yield* running(group);
      const broken = queuedOf(yield* add(owner, group, "Stored wrong"));
      // Typed later, so it is swept after the one that fails.
      yield* TestClock.adjust("1 second");
      queuedOf(yield* add(priya, group, "Priya's goes anyway"));
      yield* sql`UPDATE kin_queued_sends SET mentions_json = 'not a list'
        WHERE queued_id = ${broken.queuedId}`;
      yield* queue.finish({ orgId, wakeupId: run, status: "completed" });
      yield* queued.deliverDue(orgId).pipe(Effect.ignore);
      assert.strictEqual((yield* said(group, "Priya's goes anyway")).length, 1);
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
      // As the RPC handlers log a failed request (`rpcHandlers.ts`).
      const lines: Array<string> = [];
      const logged = Logger.layer(
        [Logger.formatJson.pipe(Logger.map((line) => void lines.push(line)))],
        { mergeWithExisting: false },
      );
      for (const failure of failures) {
        assert.deepInclude(failure, { _tag: "PersistenceDecodeError", issue: "unreadable_row" });
        yield* Effect.logWarning("Kin RPC failed.", failure).pipe(Effect.provide(logged));
      }
      assert.lengthOf(lines, 4);
      for (const line of lines) {
        assert.notInclude(line, "SchemaError");
        assert.notInclude(line, "private invented words");
      }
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
        yield* sql`SELECT queued_id AS "queuedId", state, body, mentions_json AS mentions,
            refs_json AS refs, reply_to AS "replyTo", message_id IS NOT NULL AS receipt
          FROM kin_queued_sends WHERE state IN ('sent', 'removed') ORDER BY created_at, rowid`,
        [
          {
            queuedId: sent.queuedId,
            state: "sent",
            body: "",
            mentions: "[]",
            refs: null,
            replyTo: null,
            receipt: 1,
          },
          {
            queuedId: removed.queuedId,
            state: "removed",
            body: "",
            mentions: "[]",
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
