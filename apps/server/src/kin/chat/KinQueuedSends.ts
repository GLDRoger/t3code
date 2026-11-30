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
import * as Cause from "effect/Cause";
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
import { KinEventQueue, type WaitingBehind } from "../lead/KinEventQueue.ts";
import { KinChatHub } from "./KinChatHub.ts";
import { messageForViewer } from "./messageView.ts";
import { memberReads } from "./sharing.ts";
import { KinChatRepository, type RepositoryError } from "./KinChatRepository.ts";
import { KinChatService } from "./KinChatService.ts";
import type { PersonIdentity } from "./KinIdentity.ts";

/*
 * A person's messages that wait behind one run of the one agent of their direct chat. One goes by
 * itself only when that run's provider turn finished normally (`send`); otherwise it is held for
 * its author (`stateNow`). Only its author sees one. It goes through `KinChatService.send` as its
 * author with its own client id, so a retry finds the message.
 */

const notFound = new KinChatError({ reason: "not_found", message: "Kin couldn't find that." });
const full = new KinChatError({
  reason: "invalid_state",
  message: `Up to ${KIN_QUEUED_MAX} can wait. Send one now or remove one.`,
});
const needsSendNow = new KinChatError({
  reason: "needs_send_now",
  message: "Only a message in your direct chat, while its agent is working, can wait. Send it now.",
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
  wakeupId: KinWakeupId,
  state: Schema.Literals(["waiting", "held", "sent", "removed"]),
  messageId: Schema.NullOr(KinMessageId),
  createdAt: Schema.Number,
});
type Row = typeof Row.Type;
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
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
    /** Waits behind the run the chat's agent has going there; with none, `needs_send_now`. */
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
    /** The author's Send now, for waiting or held rows alike, while the chat is still the pair. */
    readonly send: (
      people: People,
      input: KinQueuedSendInput,
    ) => Effect.Effect<KinQueuedSendResult, RepositoryError>;
    /** Tells these authors their list changed: a Stop held their rows (`KinStop`). */
    readonly told: (rows: ReadonlyArray<Changed>) => Effect.Effect<void>;
  }
>()("t3/kin/chat/KinQueuedSends") {}

/**
 * What row `q` IS now, the one rule every read of its state follows: `waiting` only while stored
 * so, its run is still going, and this process (`boot`) admitted it; any other stored `waiting` is
 * `held`. So no ending, restart or failed write ever has to hold a row to keep it from going.
 */
export const stateNow = (sql: SqlClient.SqlClient, boot: string) =>
  sql`CASE WHEN q.state <> 'waiting' THEN q.state
    WHEN q.boot_id = ${boot} AND EXISTS (SELECT 1 FROM kin_wakeups w WHERE w.org_id = q.org_id
      AND w.wakeup_id = q.wakeup_id AND w.status = 'running') THEN 'waiting'
    ELSE 'held' END`;
const columnsOf = (sql: SqlClient.SqlClient, boot: string) =>
  sql`q.org_id AS "orgId", q.queued_id AS "queuedId", q.chat_id AS "chatId",
    q.member_id AS "memberId", q.person_id AS "personId", q.client_message_id AS "clientMessageId",
    q.body, q.reply_to AS "replyTo", q.refs_json AS refs, q.agent_id AS "agentId",
    q.wakeup_id AS "wakeupId", ${stateNow(sql, boot)} AS state, q.message_id AS "messageId",
    q.created_at AS "createdAt"`;

/** What is waiting behind one run now, oldest first: what its normal end may send. */
export const waitingBehind = Effect.fn("KinQueuedSends.waitingBehind")(function* (
  orgId: KinOrgId,
  wakeupId: KinWakeupId,
  boot: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT ${columnsOf(sql, boot)} FROM kin_queued_sends q
    WHERE q.org_id = ${orgId} AND q.wakeup_id = ${wakeupId} AND q.state = 'waiting'
      AND ${stateNow(sql, boot)} = 'waiting'
    ORDER BY q.created_at, q.rowid`;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const chat = yield* KinChatService;
  const repo = yield* KinChatRepository;
  const hub = yield* KinChatHub;
  const queue = yield* Effect.serviceOption(KinEventQueue);
  const changes = yield* PubSub.unbounded<Changed>();
  // This process's own: never stored anywhere but on the rows it admits (`stateNow`).
  const boot = SecureRandom.uuidV4Unsafe();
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
  const columns = columnsOf(sql, boot);
  // A row that is over keeps no words: sent, they live in the chat; removed, nowhere. What stays
  // is the receipt a replay answers with (client id, message id) and whom it went to.
  const noWords = sql`body = '', refs_json = NULL, reply_to = NULL`;
  const told = (row: Changed) =>
    sql.afterCommit(
      PubSub.publish(changes, { orgId: row.orgId, chatId: row.chatId, memberId: row.memberId }),
    );
  // A person's membership ends in `KinChatRepository.leaveChat`, which removes their rows there; the
  // chat's own `member.removed` is their list's change, told once that leave commits. A clear
  // (`clearChat`) removes every row of the chat: their authors' lists, once it commits.
  const authorsOf = (orgId: string, chatId: string) =>
    sql<Changed>`SELECT DISTINCT org_id AS "orgId", chat_id AS "chatId", member_id AS "memberId"
      FROM kin_queued_sends WHERE org_id = ${orgId} AND chat_id = ${chatId}`;
  yield* Stream.runForEach(yield* hub.subscribeAll, (event) =>
    event.type === "member.removed" && event.member.principal._tag === "person"
      ? PubSub.publish(changes, event.member)
      : event.type === "chat.cleared"
        ? authorsOf(event.orgId, event.chatId).pipe(
            Effect.flatMap((authors) => PubSub.publishAll(changes, authors)),
            Effect.catchCause(() =>
              Effect.logWarning("Kin couldn't refresh waiting lists", { reason: "cleared" }),
            ),
          )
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
      sql`SELECT ${columns} FROM kin_queued_sends q
        WHERE q.org_id = ${author.person.orgId} AND q.chat_id = ${chatId}
          AND q.member_id = ${author.memberId} AND q.queued_id IN ${sql.in(queuedIds)}
        ORDER BY q.created_at, q.rowid`,
    );
  });
  const listOwn = Effect.fn("KinQueuedSends.listOwn")(function* (
    author: Author,
    chatId: KinChatId,
  ) {
    const open = yield* rows(
      "KinQueuedSends.listOwn",
      sql`SELECT ${columns} FROM kin_queued_sends q
        WHERE q.org_id = ${author.person.orgId} AND q.chat_id = ${chatId}
          AND q.member_id = ${author.memberId} AND q.state IN ('waiting', 'held')
        ORDER BY q.created_at, q.rowid`,
    );
    return { queued: open.filter(isOpen).map(shown) };
  });
  /** The run the chat's agent has going there now, if any: what a message waits behind. */
  const runningIn = Effect.fn("KinQueuedSends.runningIn")(function* (
    orgId: KinOrgId,
    chatId: KinChatId,
    agentId: KinAgentId,
  ) {
    const [run] = yield* query(
      "KinQueuedSends.runningIn",
      sql<{ wakeupId: string }>`SELECT w.wakeup_id AS "wakeupId" FROM kin_wakeups w
        WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId} AND w.status = 'running'
          AND EXISTS (SELECT 1 FROM kin_events e WHERE e.org_id = w.org_id
            AND e.wakeup_id = w.wakeup_id AND json_extract(e.json, '$.chatId') = ${chatId})
        ORDER BY w.started_at DESC, w.rowid DESC LIMIT 1`,
    );
    return run === undefined ? undefined : KinWakeupId.make(run.wakeupId);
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
  /** Still the two of them, the same agent, live and unpaused, in a company not paused. */
  const mayGo = Effect.fn("KinQueuedSends.mayGo")(function* (row: Row) {
    const pair = yield* pairOf(row.orgId, row.chatId);
    if (pair?.memberId !== row.memberId || pair.agentId !== row.agentId) return false;
    const [ready] = yield* query(
      "KinQueuedSends.ready",
      sql`SELECT 1 FROM kin_agents WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId}
        AND retired_at IS NULL AND paused_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM kin_org_state
          WHERE org_id = ${row.orgId} AND paused = 1)`,
    );
    return ready !== undefined;
  });
  /**
   * The only automatic sender: `KinEventQueue.finish` calls it once a wake-up's provider turn
   * finished normally, before that end commits, in a savepoint of its own whose failure is only
   * logged. What is waiting behind the run goes in order while each may go; what is left stays
   * stored `waiting` behind a run that has ended, which `stateNow` reads as held.
   */
  const send: WaitingBehind["send"] = Effect.fn("KinQueuedSends.send")(function* ({
    orgId,
    wakeupId,
  }) {
    const behind = yield* rows(
      "KinQueuedSends.waitingBehind",
      waitingBehind(orgId, wakeupId, boot).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
    for (const row of behind) {
      if (!(yield* mayGo(row))) return;
      // Its own savepoint: one refused leaves it, and those behind it, held.
      const refused = yield* post(row).pipe(
        Effect.as(undefined),
        Effect.catchCause((cause) =>
          Effect.succeed(
            Option.match(Cause.findErrorOption(cause), {
              onNone: () => "defect",
              onSome: (error) => (isKinChatError(error) ? error.reason : error._tag),
            }),
          ),
        ),
      );
      if (refused !== undefined)
        // A reason only: a log never tells that any one person's message exists.
        return yield* Effect.logInfo("Kin held waiting messages a run's end couldn't send", {
          operation: "KinQueuedSends.send",
          reason: refused,
        });
    }
  });
  /** After a run's end commits: what waited behind it now reads held, so its authors are told. */
  const ended: WaitingBehind["ended"] = ({ orgId, wakeupId }) =>
    sql<Changed>`SELECT DISTINCT org_id AS "orgId", chat_id AS "chatId", member_id AS "memberId"
      FROM kin_queued_sends WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}
        AND state = 'waiting'`.pipe(
      Effect.flatMap((authors) => PubSub.publishAll(changes, authors)),
      Effect.catchCause(() =>
        Effect.logWarning("Kin couldn't refresh waiting lists", { reason: "ended" }),
      ),
      Effect.asVoid,
    );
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

  if (Option.isSome(queue)) yield* queue.value.attachWaiting({ send, ended });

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
            sql`SELECT ${columns} FROM kin_queued_sends q
              WHERE q.org_id = ${orgId} AND q.chat_id = ${input.chatId}
                AND q.member_id = ${author.memberId}
                AND q.client_message_id = ${input.clientMessageId}`,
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
          // Only a direct chat's message waits, behind the run its one agent has going there: a
          // group, the Team room, a chat with someone else in it or an idle agent gets an
          // ordinary send from the client, and nothing is kept or posted here.
          const pair = yield* pairOf(orgId, input.chatId);
          if (pair === undefined || pair.memberId !== author.memberId) return yield* needsSendNow;
          const wakeupId = yield* runningIn(orgId, input.chatId, pair.agentId);
          if (wakeupId === undefined) return yield* needsSendNow;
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
                client_message_id, body, reply_to, refs_json, agent_id, wakeup_id, boot_id,
                state, message_id, created_at, updated_at)
              VALUES (${orgId}, ${KinQueuedId.make(SecureRandom.uuidV4Unsafe())}, ${input.chatId},
                ${author.memberId}, ${author.person.personId}, ${input.clientMessageId},
                ${input.body}, ${input.replyTo ?? null},
                ${input.refs === undefined ? null : encodeRefs(input.refs)}, ${pair.agentId},
                ${wakeupId}, ${boot}, 'waiting', NULL, ${now}, ${now})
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
    // All or nothing, from what is committed: a row a run's end sent first answers with its
    // message. One still open goes only while the chat is still its author and that agent.
    send: Effect.fn("KinQueuedSends.send")(function* (people, input) {
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const queuedIds = [...new Set(input.queuedIds)];
          const found = yield* own(author, input.chatId, queuedIds);
          if (found.length !== queuedIds.length || found.some((row) => row.state === "removed"))
            return yield* notFound;
          const messages: Array<KinMessage> = [];
          for (const row of found) {
            if (!isOpen(row)) {
              messages.push(yield* receipt(author, row.chatId, row.messageId));
              continue;
            }
            const pair = yield* pairOf(row.orgId, row.chatId);
            if (pair?.memberId !== row.memberId || pair.agentId !== row.agentId)
              return yield* needsSendNow;
            messages.push(yield* post(row));
          }
          return { messages };
        }),
      );
    }),
    told: Effect.fn("KinQueuedSends.told")(function* (held) {
      for (const row of held) yield* PubSub.publish(changes, row);
    }),
  });
});

export const layer = Layer.effect(KinQueuedSends, make);
