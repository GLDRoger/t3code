import {
  KIN_QUEUED_MAX,
  KinAgentId,
  KinChatError,
  KinChatId,
  KinMemberId,
  KinMessageId,
  KinMessageRefInput,
  KinOrgId,
  KinPersonId,
  KinQueuedId,
  KinWakeupId,
  type KinMessage,
  type KinQueuedAddInput,
  type KinQueuedAddResult,
  type KinQueuedEditInput,
  type KinQueuedList,
  type KinQueuedMessage,
  type KinQueuedRemoveInput,
  type KinQueuedRemoveResult,
  type KinQueuedSendInput,
  type KinQueuedSendResult,
  type KinQueuedSubscribeInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { PersistenceDecodeError, toPersistenceSqlError } from "../../persistence/Errors.ts";
import { wasPersonStopped } from "../lead/KinEventQueue.ts";
import { KinChatHub } from "./KinChatHub.ts";
import { messageForViewer } from "./messageView.ts";
import { memberReads } from "./sharing.ts";
import { KinChatRepository, type RepositoryError } from "./KinChatRepository.ts";
import { KinChatService } from "./KinChatService.ts";
import type { PersonIdentity } from "./KinIdentity.ts";

/*
 * A person's messages that wait until the one agent of their direct chat ends its run there. Only
 * its author sees one. It goes through `KinChatService.send` as its author with its own client
 * id, so a retry finds the message instead of sending it twice.
 */

const notFound = new KinChatError({ reason: "not_found", message: "Kin couldn't find that." });
const full = new KinChatError({
  reason: "invalid_state",
  message: `Up to ${KIN_QUEUED_MAX} can wait. Send one now or remove one.`,
});
const needsSendNow = new KinChatError({
  reason: "needs_send_now",
  message: "Only a message in your direct chat with an agent can wait. Send this one now.",
});
const isKinChatError = Schema.is(KinChatError);

const Row = Schema.Struct({
  orgId: KinOrgId,
  queuedId: KinQueuedId,
  chatId: KinChatId,
  memberId: KinMemberId,
  personId: KinPersonId,
  clientMessageId: Schema.String,
  body: Schema.String,
  replyTo: Schema.NullOr(KinMessageId),
  refs: Schema.NullOr(Schema.fromJsonString(Schema.Array(KinMessageRefInput))),
  agentId: KinAgentId,
  after: Schema.fromJsonString(Schema.Array(KinWakeupId)),
  state: Schema.Literals(["waiting", "held", "sent", "removed"]),
  messageId: Schema.NullOr(KinMessageId),
  createdAt: Schema.Number,
});
type Row = typeof Row.Type;
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeRefs = Schema.encodeSync(Schema.fromJsonString(Schema.Array(KinMessageRefInput)));

type Open = "waiting" | "held";
type People = ReadonlyArray<PersonIdentity>;
type Author = { readonly person: PersonIdentity; readonly memberId: KinMemberId };
type Changed = { readonly orgId: string; readonly chatId: string; readonly memberId: string };

const shown = (row: Row & { readonly state: Open }): KinQueuedMessage => ({
  queuedId: row.queuedId,
  chatId: row.chatId,
  body: row.body,
  replyTo: row.replyTo,
  agentId: row.agentId,
  state: row.state,
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
});
const isOpen = (row: Row): row is Row & { readonly state: Open } =>
  row.state === "waiting" || row.state === "held";

export class KinQueuedSends extends Context.Service<
  KinQueuedSends,
  {
    /** The caller's own open rows in the chat, oldest first, now and after each change. */
    readonly subscribe: (
      people: People,
      input: KinQueuedSubscribeInput,
    ) => Stream.Stream<KinQueuedList, RepositoryError>;
    /** Waits behind the run the chat's agent has going there; with none, it is sent now. */
    readonly add: (
      people: People,
      input: KinQueuedAddInput,
    ) => Effect.Effect<KinQueuedAddResult, RepositoryError>;
    readonly edit: (
      people: People,
      input: KinQueuedEditInput,
    ) => Effect.Effect<KinQueuedMessage, RepositoryError>;
    readonly remove: (
      people: People,
      input: KinQueuedRemoveInput,
    ) => Effect.Effect<KinQueuedRemoveResult, RepositoryError>;
    /** The author's Send now, for waiting or held rows alike. */
    readonly send: (
      people: People,
      input: KinQueuedSendInput,
    ) => Effect.Effect<KinQueuedSendResult, RepositoryError>;
    /**
     * Sends every waiting row whose runs have all ended, oldest first; a row behind a run a
     * person stopped, or in a chat no longer just its person and agent, is held instead. Safe to
     * run at any time, as often as wanted.
     */
    readonly deliverDue: (orgId: KinOrgId) => Effect.Effect<void, RepositoryError>;
    /** Tells these authors their list changed: a Stop held their rows (`KinStop`). */
    readonly told: (rows: ReadonlyArray<Changed>) => Effect.Effect<void>;
  }
>()("t3/kin/chat/KinQueuedSends") {}

/** Each author's waiting messages in each chat, oldest first: what one sweep goes through. */
export const waitingCohorts = Effect.fn("KinQueuedSends.waitingCohorts")(function* (
  orgId: KinOrgId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ chatId: string; memberId: string }>`SELECT chat_id AS "chatId",
      member_id AS "memberId" FROM kin_queued_sends
    WHERE org_id = ${orgId} AND state = 'waiting'
    GROUP BY chat_id, member_id ORDER BY MIN(created_at), chat_id, member_id`;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const chat = yield* KinChatService;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const changes = yield* PubSub.unbounded<Changed>();
  const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((cause) =>
          SqlError.isSqlError(cause)
            ? toPersistenceSqlError("KinQueuedSends.transaction")(cause)
            : cause,
        ),
      );
  const query = <A>(operation: string, statement: Effect.Effect<A, SqlError.SqlError>) =>
    statement.pipe(Effect.mapError(toPersistenceSqlError(operation)));
  const rows = (
    operation: string,
    statement: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
  ) =>
    query(operation, statement).pipe(
      Effect.flatMap((found) =>
        decodeRows(found).pipe(
          // A reason only, never the parse cause: that carries the row's words to the logs.
          Effect.mapError(() => new PersistenceDecodeError({ operation, issue: "unreadable_row" })),
        ),
      ),
    );
  const columns = sql.literal(`org_id AS "orgId", queued_id AS "queuedId", chat_id AS "chatId",
    member_id AS "memberId", person_id AS "personId", client_message_id AS "clientMessageId",
    body, reply_to AS "replyTo", refs_json AS refs, agent_id AS "agentId", after_json AS after,
    state, message_id AS "messageId", created_at AS "createdAt"`);
  // A row that is over keeps no words: sent, they live in the chat; removed, nowhere. What stays
  // is the receipt a replay answers with (client id, message id) and whom it went to.
  const noWords = sql`body = '', refs_json = NULL, reply_to = NULL`;
  const told = (row: Changed) =>
    sql.afterCommit(
      PubSub.publish(changes, { orgId: row.orgId, chatId: row.chatId, memberId: row.memberId }),
    );
  // A person's membership ends in `KinChatRepository.leaveChat`, which removes their rows there; the
  // chat's own `member.removed` is their list's change, told once that leave commits.
  yield* Stream.runForEach(yield* hub.subscribeAll, (event) =>
    event.type === "member.removed" && event.member.principal._tag === "person"
      ? PubSub.publish(changes, event.member)
      : Effect.void,
  ).pipe(Effect.forkScoped);

  /** Who of the session may use their own list here: an active member of the chat. */
  const authorOf = Effect.fn("KinQueuedSends.authorOf")(function* (
    people: People,
    chatId: KinChatId,
  ) {
    for (const person of people) {
      const [member] = yield* query(
        "KinQueuedSends.authorOf",
        sql<{ memberId: string }>`SELECT member_id AS "memberId" FROM kin_chat_members
          WHERE org_id = ${person.orgId} AND chat_id = ${chatId} AND principal_kind = 'person'
            AND person_id = ${person.personId} AND left_at IS NULL
          ORDER BY member_id LIMIT 1`,
      );
      if (member !== undefined) return { person, memberId: KinMemberId.make(member.memberId) };
    }
    return yield* notFound;
  });
  /**
   * The chat's one person and one agent, when it is a live direct chat of just those two: the
   * only chat a message waits in. From the chat's kind and live members, never from the words.
   */
  const pairOf = Effect.fn("KinQueuedSends.pairOf")(function* (orgId: KinOrgId, chatId: KinChatId) {
    const [pair] = yield* query(
      "KinQueuedSends.pairOf",
      sql<{ memberId: string; agentId: string }>`SELECT
          MAX(CASE WHEN m.principal_kind = 'person' THEN m.member_id END) AS "memberId",
          MAX(CASE WHEN m.principal_kind = 'agent' THEN m.agent_id END) AS "agentId"
        FROM kin_chats c JOIN kin_chat_members m ON m.org_id = c.org_id
          AND m.chat_id = c.chat_id AND m.left_at IS NULL
        WHERE c.org_id = ${orgId} AND c.chat_id = ${chatId} AND c.kind = 'direct'
          AND c.archived_at IS NULL
        HAVING COUNT(*) = 2 AND SUM(m.principal_kind = 'person') = 1
          AND SUM(m.principal_kind = 'agent') = 1`,
    );
    return pair === undefined
      ? undefined
      : { memberId: KinMemberId.make(pair.memberId), agentId: KinAgentId.make(pair.agentId) };
  });
  const own = Effect.fn("KinQueuedSends.own")(function* (
    author: Author,
    chatId: KinChatId,
    queuedIds: ReadonlyArray<KinQueuedId>,
  ) {
    return yield* rows(
      "KinQueuedSends.own",
      sql`SELECT ${columns} FROM kin_queued_sends
        WHERE org_id = ${author.person.orgId} AND chat_id = ${chatId}
          AND member_id = ${author.memberId} AND queued_id IN ${sql.in(queuedIds)}
        ORDER BY created_at, rowid`,
    );
  });
  const listOwn = Effect.fn("KinQueuedSends.listOwn")(function* (
    author: Author,
    chatId: KinChatId,
  ) {
    const open = yield* rows(
      "KinQueuedSends.listOwn",
      sql`SELECT ${columns} FROM kin_queued_sends
        WHERE org_id = ${author.person.orgId} AND chat_id = ${chatId}
          AND member_id = ${author.memberId} AND state IN ('waiting', 'held')
        ORDER BY created_at, rowid`,
    );
    return { queued: open.filter(isOpen).map(shown) };
  });
  /**
   * The agent's latest wake-up in this chat: a message waits behind it while it runs. A Stop
   * holds it, whether its run is still stopping or has ended: Stop's mark stays on the lane until
   * the agent next runs here.
   */
  const laneOf = Effect.fn("KinQueuedSends.laneOf")(function* (
    orgId: KinOrgId,
    chatId: KinChatId,
    agentId: KinAgentId,
  ) {
    const [latest] = yield* query(
      "KinQueuedSends.laneOf",
      sql<{ wakeupId: string; running: number }>`SELECT w.wakeup_id AS "wakeupId",
          w.status = 'running' AS running FROM kin_wakeups w
        WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId} AND w.retired_at IS NULL
          AND EXISTS (SELECT 1 FROM kin_events e WHERE e.org_id = w.org_id
            AND e.wakeup_id = w.wakeup_id AND json_extract(e.json, '$.chatId') = ${chatId})
        ORDER BY w.started_at DESC, w.rowid DESC LIMIT 1`,
    );
    if (latest === undefined) return { after: [], stopped: false };
    const wakeupId = KinWakeupId.make(latest.wakeupId);
    const stopped = yield* wasPersonStopped({ orgId, wakeupId }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(toPersistenceSqlError("KinQueuedSends.laneStopped")),
    );
    return { after: latest.running === 1 ? [wakeupId] : [], stopped };
  });
  const settle = Effect.fn("KinQueuedSends.settle")(function* (
    row: Row,
    state: "held" | "removed",
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* transaction(
      Effect.gen(function* () {
        const words = state === "removed" ? sql`, ${noWords}` : sql``;
        const moved = yield* query(
          "KinQueuedSends.settle",
          sql`UPDATE kin_queued_sends SET state = ${state}, updated_at = ${now}${words}
            WHERE org_id = ${row.orgId} AND queued_id = ${row.queuedId} AND state = 'waiting'
            RETURNING 1`,
        );
        if (moved.length > 0) yield* told(row);
      }),
    );
  });
  /**
   * Posts the row, as read in the caller's transaction, as its author, and marks it sent with its
   * message. Its own savepoint: a refusal leaves the row as it was.
   */
  const post = Effect.fn("KinQueuedSends.post")(function* (row: Row) {
    return yield* transaction(
      Effect.gen(function* () {
        const message = yield* chat.send(
          { _tag: "person", orgId: row.orgId, personId: row.personId },
          {
            chatId: row.chatId,
            clientMessageId: row.clientMessageId,
            body: row.body,
            ...(row.replyTo === null ? {} : { replyTo: row.replyTo }),
            ...(row.refs === null ? {} : { refs: row.refs }),
          },
        );
        const now = yield* Clock.currentTimeMillis;
        // The row keeps its agent with the receipt: the wake-up it starts is for that one alone.
        const flipped = yield* query(
          "KinQueuedSends.markSent",
          sql`UPDATE kin_queued_sends SET state = 'sent', message_id = ${message.messageId},
              ${noWords}, updated_at = ${now}
            WHERE org_id = ${row.orgId} AND queued_id = ${row.queuedId}
              AND state IN ('waiting', 'held')
            RETURNING 1`,
        );
        // Another process moved it after this transaction read it: nothing of this one stands.
        if (flipped.length === 0) return yield* notFound;
        yield* told(row);
        return message;
      }),
    );
  });
  /** Whether a waiting row, as read now, still waits, is held for its author, or may go. */
  const judge = Effect.fn("KinQueuedSends.judge")(function* (row: Row) {
    const { orgId } = row;
    const runs =
      row.after.length === 0
        ? []
        : yield* query(
            "KinQueuedSends.runs",
            sql<{ status: string }>`SELECT status FROM kin_wakeups WHERE org_id = ${orgId}
              AND wakeup_id IN ${sql.in(row.after)}`,
          );
    if (runs.some((run) => run.status === "running")) return "wait" as const;
    // A run stopped, by a person's Stop or anything else: nothing goes by itself after it.
    if (runs.some((run) => run.status === "interrupted")) return "held" as const;
    const stopped = yield* Effect.forEach(row.after, (wakeupId) =>
      wasPersonStopped({ orgId, wakeupId }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(toPersistenceSqlError("KinQueuedSends.wasPersonStopped")),
      ),
    );
    if (stopped.some(Boolean)) return "held" as const;
    // Still the two of them, the same agent, live and not paused; else its author decides.
    const pair = yield* pairOf(orgId, row.chatId);
    if (pair?.memberId !== row.memberId || pair.agentId !== row.agentId) return "held" as const;
    const [ready] = yield* query(
      "KinQueuedSends.agentReady",
      sql`SELECT 1 FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${row.agentId}
        AND retired_at IS NULL AND paused_at IS NULL`,
    );
    return ready === undefined ? ("held" as const) : ("send" as const);
  });
  /**
   * One author's waiting rows in one chat, read, judged and posted in order in one transaction, so
   * a wake-up sees all of them or none. None overtakes an earlier one: behind one that still
   * waits the rest wait, and behind one held, or refused now, the rest are held with it.
   */
  const deliverCohort = Effect.fn("KinQueuedSends.deliverCohort")(function* (
    orgId: KinOrgId,
    chatId: KinChatId,
    memberId: KinMemberId,
  ) {
    /** Why a row was refused now, if it was: counted by the sweep, never named row by row. */
    let refused: string | undefined;
    yield* transaction(
      Effect.gen(function* () {
        const cohort = yield* rows(
          "KinQueuedSends.cohort",
          sql`SELECT ${columns} FROM kin_queued_sends
            WHERE org_id = ${orgId} AND chat_id = ${chatId} AND member_id = ${memberId}
              AND state = 'waiting'
            ORDER BY created_at, rowid`,
        );
        const [member] = yield* query(
          "KinQueuedSends.stillMember",
          sql`SELECT 1 FROM kin_chat_members WHERE org_id = ${orgId} AND chat_id = ${chatId}
            AND member_id = ${memberId} AND left_at IS NULL`,
        );
        // Its author left the chat: nobody is left to see or send these.
        if (member === undefined) {
          for (const row of cohort) yield* settle(row, "removed");
          return;
        }
        for (const [index, row] of cohort.entries()) {
          const verdict = yield* judge(row);
          if (verdict === "wait") return;
          const sent =
            verdict === "send"
              ? yield* post(row).pipe(
                  Effect.as(true),
                  // Refused now (the chat changed under it): it stays with its author.
                  Effect.catchIf(isKinChatError, (error) =>
                    Effect.sync(() => {
                      refused = error.reason;
                      return false;
                    }),
                  ),
                )
              : false;
          if (!sent) {
            for (const rest of cohort.slice(index)) yield* settle(rest, "held");
            return;
          }
        }
      }),
    );
    return refused;
  });
  /**
   * A message as its author may read it in this chat now, by the chat's own read rule and their
   * history floor: the reply to a replay or a lost race.
   */
  const receipt = Effect.fn("KinQueuedSends.receipt")(function* (
    author: Author,
    chatId: KinChatId,
    messageId: KinMessageId | null,
  ) {
    if (messageId === null) return yield* notFound;
    const { orgId } = author.person;
    const message = yield* repo.getMessage({ orgId, messageId });
    if (Option.isNone(message) || message.value.chatId !== chatId) return yield* notFound;
    const reads = yield* memberReads(sql, { orgId, memberId: author.memberId, messageId }).pipe(
      Effect.mapError(toPersistenceSqlError("KinQueuedSends.receiptReadable")),
    );
    if (!reads) return yield* notFound;
    return messageForViewer(message.value, {
      _tag: "person",
      personId: author.person.personId,
    });
  });

  return KinQueuedSends.of({
    subscribe: (people, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          // Subscribed before the first read, so no change between the two is missed.
          const subscription = yield* PubSub.subscribe(changes);
          const mine = (changed: Changed) =>
            changed.orgId === author.person.orgId &&
            changed.chatId === input.chatId &&
            changed.memberId === author.memberId;
          // Every read asks who may read it again; once its author has left, it clears and ends.
          const read = transaction(
            authorOf(people, input.chatId).pipe(
              Effect.flatMap((again) =>
                again.memberId === author.memberId
                  ? listOwn(again, input.chatId).pipe(Effect.asSome)
                  : Effect.succeed(Option.none<KinQueuedList>()),
              ),
              Effect.catchIf(
                (error) => error === notFound,
                () => Effect.succeed(Option.none<KinQueuedList>()),
              ),
            ),
          );
          return Stream.concat(
            Stream.make(undefined),
            Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(Stream.filter(mine)),
          ).pipe(
            Stream.mapEffect(() => read),
            Stream.takeUntil(Option.isNone),
            Stream.map(Option.getOrElse((): KinQueuedList => ({ queued: [] }))),
          );
        }),
      ),
    // One transaction from who is asking to the insert: a leave or a join that commits first is
    // seen here.
    add: Effect.fn("KinQueuedSends.add")(function* (people, input) {
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const { orgId } = author.person;
          yield* chat.mayPost(author.person, input.chatId);
          const byClient = rows(
            "KinQueuedSends.byClient",
            sql`SELECT ${columns} FROM kin_queued_sends
              WHERE org_id = ${orgId} AND chat_id = ${input.chatId}
                AND member_id = ${author.memberId} AND client_message_id = ${input.clientMessageId}`,
          );
          const replay = Effect.fn("KinQueuedSends.replay")(function* (row: Row) {
            if (isOpen(row)) return { _tag: "queued" as const, queued: shown(row) };
            if (row.state === "removed") return yield* notFound;
            return {
              _tag: "sent" as const,
              message: yield* receipt(author, row.chatId, row.messageId),
            };
          });
          const [stored] = yield* byClient;
          if (stored !== undefined) return yield* replay(stored);
          const posted = yield* repo.findClientMessage({
            orgId,
            chatId: input.chatId,
            memberId: author.memberId,
            kind: "send",
            clientId: input.clientMessageId,
          });
          if (Option.isSome(posted))
            return {
              _tag: "sent" as const,
              message: yield* receipt(author, input.chatId, posted.value.messageId),
            };
          // Only a direct chat's message waits, for its one agent: a group, the Team room or any
          // chat with someone else in it goes through Send now, and nothing is kept here.
          const pair = yield* pairOf(orgId, input.chatId);
          if (pair === undefined || pair.memberId !== author.memberId) return yield* needsSendNow;
          const { after, stopped } = yield* laneOf(orgId, input.chatId, pair.agentId);
          // Sent at once only into a lane truly idle: after a Stop, it waits for its author.
          if (after.length === 0 && !stopped)
            return {
              _tag: "sent" as const,
              message: yield* chat.send(author.person, {
                chatId: input.chatId,
                clientMessageId: input.clientMessageId,
                body: input.body,
                ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
                ...(input.refs === undefined ? {} : { refs: input.refs }),
              }),
            };
          const [open] = yield* query(
            "KinQueuedSends.count",
            sql<{ count: number }>`SELECT COUNT(*) AS count FROM kin_queued_sends
              WHERE org_id = ${orgId} AND chat_id = ${input.chatId}
                AND member_id = ${author.memberId} AND state IN ('waiting', 'held')`,
          );
          if ((open?.count ?? 0) >= KIN_QUEUED_MAX) return yield* full;
          const now = yield* Clock.currentTimeMillis;
          yield* query(
            "KinQueuedSends.insert",
            sql`INSERT INTO kin_queued_sends (org_id, queued_id, chat_id, member_id, person_id,
                client_message_id, body, reply_to, refs_json, agent_id, after_json, state,
                message_id, created_at, updated_at)
              VALUES (${orgId}, ${KinQueuedId.make(SecureRandom.uuidV4Unsafe())}, ${input.chatId},
                ${author.memberId}, ${author.person.personId}, ${input.clientMessageId},
                ${input.body}, ${input.replyTo ?? null},
                ${input.refs === undefined ? null : encodeRefs(input.refs)}, ${pair.agentId},
                ${encodeIds(after)}, ${stopped ? "held" : "waiting"}, NULL, ${now}, ${now})
              ON CONFLICT (org_id, chat_id, member_id, client_message_id) DO NOTHING`,
          );
          yield* told({ orgId, chatId: input.chatId, memberId: author.memberId });
          // Another process's twin add that won the insert answers for both.
          const [row] = yield* byClient;
          return row === undefined ? yield* notFound : yield* replay(row);
        }),
      );
    }),
    // The words change, nothing else: it is for the same agent and waits for the same run.
    edit: Effect.fn("KinQueuedSends.edit")(function* (people, input) {
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const [row] = yield* own(author, input.chatId, [input.queuedId]);
          if (row === undefined || !isOpen(row)) return yield* notFound;
          const now = yield* Clock.currentTimeMillis;
          const changed = yield* query(
            "KinQueuedSends.edit",
            sql`UPDATE kin_queued_sends SET body = ${input.body}, updated_at = ${now}
              WHERE org_id = ${row.orgId} AND queued_id = ${row.queuedId}
                AND state IN ('waiting', 'held')
              RETURNING 1`,
          );
          if (changed.length === 0) return yield* notFound;
          yield* told(row);
          return shown({ ...row, body: input.body });
        }),
      );
    }),
    remove: Effect.fn("KinQueuedSends.remove")(function* (people, input) {
      const now = yield* Clock.currentTimeMillis;
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const removed = yield* query(
            "KinQueuedSends.remove",
            sql`UPDATE kin_queued_sends SET state = 'removed', ${noWords}, updated_at = ${now}
              WHERE org_id = ${author.person.orgId} AND queued_id = ${input.queuedId}
                AND chat_id = ${input.chatId} AND member_id = ${author.memberId}
                AND state IN ('waiting', 'held')
              RETURNING 1`,
          );
          if (removed.length === 0) return yield* notFound;
          yield* told({
            orgId: author.person.orgId,
            chatId: input.chatId,
            memberId: author.memberId,
          });
          return {};
        }),
      );
    }),
    // All or nothing, from what is committed: a row delivery sent first answers with its message.
    send: Effect.fn("KinQueuedSends.send")(function* (people, input) {
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const queuedIds = [...new Set(input.queuedIds)];
          const found = yield* own(author, input.chatId, queuedIds);
          if (found.length !== queuedIds.length || found.some((row) => row.state === "removed"))
            return yield* notFound;
          const messages: Array<KinMessage> = [];
          for (const row of found)
            messages.push(
              isOpen(row) ? yield* post(row) : yield* receipt(author, row.chatId, row.messageId),
            );
          return { messages };
        }),
      );
    }),
    told: Effect.fn("KinQueuedSends.told")(function* (held) {
      for (const row of held) yield* PubSub.publish(changes, row);
    }),
    deliverDue: Effect.fn("KinQueuedSends.deliverDue")(function* (orgId) {
      const cohorts = yield* waitingCohorts(orgId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(toPersistenceSqlError("KinQueuedSends.waiting")),
      );
      // Each on its own: one that fails leaves the rest to go, and the next sweep tries it again.
      let failed = 0;
      const refused: Record<string, number> = {};
      for (const cohort of cohorts) {
        const reason = yield* deliverCohort(
          orgId,
          KinChatId.make(cohort.chatId),
          KinMemberId.make(cohort.memberId),
        ).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              failed += 1;
              return undefined;
            }),
          ),
        );
        if (reason !== undefined) refused[reason] = (refused[reason] ?? 0) + 1;
      }
      // Counts and reasons only: a log never tells that any one person's message exists.
      if (failed > 0)
        yield* Effect.logWarning("Kin couldn't send some waiting messages", {
          orgId,
          failed,
          reason: "cohort_failed",
        });
      if (Object.keys(refused).length > 0)
        yield* Effect.logInfo("Kin held waiting messages the chat refused", { orgId, refused });
    }),
  });
});

export const layer = Layer.effect(KinQueuedSends, make);
