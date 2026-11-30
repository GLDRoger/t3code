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
import { wakeTargets } from "../lead/ChatWake.ts";
import { talkedOverBy } from "../team/teamRoom.ts";
import { KinChatHub } from "./KinChatHub.ts";
import { KinRefreshHub } from "./KinRefreshHub.ts";
import { roomReadable } from "./memberAccess.ts";
import { messageForViewer } from "./messageView.ts";
import { memberReads } from "./sharing.ts";
import { KinChatRepository, type RepositoryError } from "./KinChatRepository.ts";
import { KinChatService } from "./KinChatService.ts";
import { KinIdentity, type PersonIdentity } from "./KinIdentity.ts";

/*
 * A person's messages that wait until the agents they are for finish their run in this chat. A row
 * is not a chat message: only its author sees it, and nothing else reads this table. Each one goes
 * through `KinChatService.send` as its author, with its own client id, so a retry finds the
 * message instead of sending it twice; from there today's queue, steer and floor take over.
 */

const notFound = new KinChatError({ reason: "not_found", message: "Kin couldn't find that." });
const full = new KinChatError({
  reason: "invalid_state",
  message: `Up to ${KIN_QUEUED_MAX} can wait. Send one now or remove one.`,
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
  mentions: Schema.fromJsonString(Schema.Array(KinMemberId)),
  replyTo: Schema.NullOr(KinMessageId),
  refs: Schema.NullOr(Schema.fromJsonString(Schema.Array(KinMessageRefInput))),
  forAgentIds: Schema.fromJsonString(Schema.Array(KinAgentId)),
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
  mentions: row.mentions,
  replyTo: row.replyTo,
  forAgentIds: row.forAgentIds,
  state: row.state,
  createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
});
const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  new Set(a).size === new Set(b).size && a.every((id) => b.includes(id));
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
    /** Waits behind the runs its agents have going in this chat; with none, it is sent now. */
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
     * person stopped is held instead. Safe to run at any time, as often as wanted.
     */
    readonly deliverDue: (orgId: KinOrgId) => Effect.Effect<void, RepositoryError>;
    /**
     * Run in the transaction of a person's Stop (`KinStop.markPersonStopped`): every waiting row
     * for the stopped wake-up's agent in its chat is held, and its author told once it commits.
     */
    readonly holdLane: (input: {
      readonly orgId: KinOrgId;
      readonly wakeupId: KinWakeupId;
    }) => Effect.Effect<void, RepositoryError>;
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
  const identity = yield* KinIdentity;
  const hub = yield* KinChatHub;
  const refresh = yield* Effect.serviceOption(KinRefreshHub);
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
    body, mentions_json AS mentions, reply_to AS "replyTo", refs_json AS refs,
    agent_ids_json AS "forAgentIds", after_json AS after, state, message_id AS "messageId",
    created_at AS "createdAt"`);
  // A row that is over keeps no words: sent, they live in the chat; removed, nowhere. What stays
  // is the receipt a replay answers with (client id, message id) and whom it went to.
  const noWords = sql`body = '', mentions_json = '[]', refs_json = NULL, reply_to = NULL`;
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

  /** Who of the session may use their own list here: an active member who may read the chat. */
  const authorOf = Effect.fn("KinQueuedSends.authorOf")(function* (
    people: People,
    chatId: KinChatId,
  ) {
    for (const person of people) {
      const [member] = yield* query(
        "KinQueuedSends.authorOf",
        sql<{ memberId: string; teamId: string | null }>`SELECT m.member_id AS "memberId",
            c.team_id AS "teamId" FROM kin_chat_members m
          JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id
          WHERE m.org_id = ${person.orgId} AND m.chat_id = ${chatId}
            AND m.principal_kind = 'person' AND m.person_id = ${person.personId}
            AND m.left_at IS NULL
          ORDER BY m.member_id LIMIT 1`,
      );
      // The chat's own read rule: a member row alone never lets a teammate read the Team room.
      if (
        member !== undefined &&
        (yield* roomReadable(person, member).pipe(Effect.provideService(SqlClient.SqlClient, sql)))
      )
        return { person, memberId: KinMemberId.make(member.memberId) };
    }
    return yield* notFound;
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
   * Each agent's latest wake-up in this chat: the runs a message waits behind are the running
   * ones. A Stop holds it, whether its run is still stopping or has ended: Stop's mark stays on
   * the lane until the agent next runs here.
   */
  const laneOf = Effect.fn("KinQueuedSends.laneOf")(function* (
    orgId: KinOrgId,
    chatId: KinChatId,
    agentIds: ReadonlyArray<string>,
  ) {
    const after: Array<KinWakeupId> = [];
    let stopped = false;
    for (const agentId of agentIds) {
      const [latest] = yield* query(
        "KinQueuedSends.laneOf",
        sql<{ wakeupId: string; running: number }>`SELECT w.wakeup_id AS "wakeupId",
            w.status = 'running' AS running FROM kin_wakeups w
          WHERE w.org_id = ${orgId} AND w.agent_id = ${agentId} AND w.retired_at IS NULL
            AND EXISTS (SELECT 1 FROM kin_events e WHERE e.org_id = w.org_id
              AND e.wakeup_id = w.wakeup_id AND json_extract(e.json, '$.chatId') = ${chatId})
          ORDER BY w.started_at DESC, w.rowid DESC LIMIT 1`,
      );
      if (latest === undefined) continue;
      const wakeupId = KinWakeupId.make(latest.wakeupId);
      if (latest.running === 1) after.push(wakeupId);
      if (
        yield* wasPersonStopped({ orgId, wakeupId }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(toPersistenceSqlError("KinQueuedSends.laneStopped")),
        )
      )
        stopped = true;
    }
    return { after, stopped };
  });
  /**
   * Whom a person's message here goes to, as the chat routes it (`ChatWake`): the agents a Team-room
   * message has talk it over, else the ones it mentions, else the chat's lead. Admission, every
   * check before it goes and the wake-up it starts all use this one rule.
   */
  const targetsOf = Effect.fn("KinQueuedSends.targetsOf")(function* (
    message: Pick<Row, "orgId" | "chatId" | "personId" | "body" | "mentions">,
  ) {
    const { orgId, chatId } = message;
    const talked = yield* talkedOverBy({
      orgId,
      chatId,
      personId: message.personId,
      body: message.body,
      ownerPersonId: identity.owner.personId,
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(toPersistenceSqlError("KinQueuedSends.talkedOver")),
    );
    if (talked.length > 0) return talked;
    const targets = yield* wakeTargets(orgId, chatId, message.mentions).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    return targets.map((target) => KinAgentId.make(target.agentId));
  });
  /** Whether the chat would send it to exactly the agents it was kept for, all here, none paused. */
  const stillFor = Effect.fn("KinQueuedSends.stillFor")(function* (
    row: Pick<Row, "orgId" | "chatId" | "personId" | "body" | "mentions" | "forAgentIds">,
  ) {
    const targets = yield* targetsOf(row);
    const paused =
      row.forAgentIds.length === 0
        ? []
        : yield* query(
            "KinQueuedSends.paused",
            sql`SELECT 1 FROM kin_agents WHERE org_id = ${row.orgId}
              AND agent_id IN ${sql.in(row.forAgentIds)} AND paused_at IS NOT NULL LIMIT 1`,
          );
    return paused.length === 0 && sameIds(targets, row.forAgentIds);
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
            mentions: row.mentions,
            ...(row.replyTo === null ? {} : { replyTo: row.replyTo }),
            ...(row.refs === null ? {} : { refs: row.refs }),
          },
        );
        // Whom it goes to, kept with its receipt: the wake-up it starts reads them (`ChatWake`).
        // For delivery they are the ones it waited for; Send now's are today's, as a send's are.
        const forAgentIds = yield* targetsOf(row);
        const now = yield* Clock.currentTimeMillis;
        const flipped = yield* query(
          "KinQueuedSends.markSent",
          sql`UPDATE kin_queued_sends SET state = 'sent', message_id = ${message.messageId},
              agent_ids_json = ${encodeIds(forAgentIds)}, ${noWords}, updated_at = ${now}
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
    const running =
      row.after.length === 0
        ? []
        : yield* query(
            "KinQueuedSends.stillRunning",
            sql`SELECT 1 FROM kin_wakeups WHERE org_id = ${orgId}
              AND wakeup_id IN ${sql.in(row.after)} AND status = 'running' LIMIT 1`,
          );
    if (running.length > 0) return "wait" as const;
    const stopped = yield* Effect.forEach(row.after, (wakeupId) =>
      wasPersonStopped({ orgId, wakeupId }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(toPersistenceSqlError("KinQueuedSends.wasPersonStopped")),
      ),
    );
    if (stopped.some(Boolean)) return "held" as const;
    // Only to whom it was kept for; else its author decides.
    return (yield* stillFor(row)) ? ("send" as const) : ("held" as const);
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
   * history floor (one who left and rejoined no longer reads it): the reply to a replay or a lost race.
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
          // A person's level moves what they may read (the Team room): each move asks again. Its
          // first, at once, is the first read, so no move after it is missed.
          const levels = Option.isNone(refresh)
            ? Stream.make(undefined)
            : refresh.value.changes(author.person.orgId).pipe(
                Stream.map((revisions) => revisions.people),
                Stream.changes,
              );
          // Every read asks the chat's read rule again; once it says no, the list clears and ends.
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
          return Stream.merge(
            levels,
            Stream.fromEffectRepeat(PubSub.take(subscription)).pipe(Stream.filter(mine)),
          ).pipe(
            Stream.mapEffect(() => read),
            Stream.takeUntil(Option.isNone),
            Stream.map(Option.getOrElse((): KinQueuedList => ({ queued: [] }))),
          );
        }),
      ),
    // One transaction from who is asking to the insert: a leave that commits first is seen here.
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
          const mentions = input.mentions ?? [];
          const forAgentIds = yield* targetsOf({
            orgId,
            chatId: input.chatId,
            personId: author.person.personId,
            body: input.body,
            mentions,
          });
          const { after, stopped } = yield* laneOf(orgId, input.chatId, forAgentIds);
          // Sent at once only into a lane truly idle: after a Stop, it waits for its author.
          if (after.length === 0 && !stopped)
            return {
              _tag: "sent" as const,
              message: yield* chat.send(author.person, {
                chatId: input.chatId,
                clientMessageId: input.clientMessageId,
                body: input.body,
                mentions,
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
                client_message_id, body, mentions_json, reply_to, refs_json, agent_ids_json,
                after_json, state, message_id, created_at, updated_at)
              VALUES (${orgId}, ${KinQueuedId.make(SecureRandom.uuidV4Unsafe())}, ${input.chatId},
                ${author.memberId}, ${author.person.personId}, ${input.clientMessageId},
                ${input.body}, ${encodeIds(mentions)}, ${input.replyTo ?? null},
                ${input.refs === undefined ? null : encodeRefs(input.refs)},
                ${encodeIds(forAgentIds)}, ${encodeIds(after)}, ${stopped ? "held" : "waiting"},
                NULL, ${now}, ${now})
              ON CONFLICT (org_id, chat_id, member_id, client_message_id) DO NOTHING`,
          );
          yield* told({ orgId, chatId: input.chatId, memberId: author.memberId });
          // Another process's twin add that won the insert answers for both.
          const [row] = yield* byClient;
          return row === undefined ? yield* notFound : yield* replay(row);
        }),
      );
    }),
    edit: Effect.fn("KinQueuedSends.edit")(function* (people, input) {
      return yield* transaction(
        Effect.gen(function* () {
          const author = yield* authorOf(people, input.chatId);
          const { orgId } = author.person;
          const [row] = yield* own(author, input.chatId, [input.queuedId]);
          if (row === undefined || !isOpen(row)) return yield* notFound;
          const mentions = input.mentions ?? row.mentions;
          // Whom it is for moves only when its author changes whom it names. Else it stays as
          // kept, and is held once the chat would send it to anyone else.
          const readdressed = !sameIds(mentions, row.mentions);
          const forAgentIds = readdressed
            ? yield* targetsOf({ ...row, body: input.body, mentions })
            : row.forAgentIds;
          const strayed = !readdressed && !(yield* stillFor({ ...row, body: input.body }));
          // It still waits for what it waited for, and for any run its new agents have here.
          const lane = yield* laneOf(orgId, input.chatId, forAgentIds);
          const after = [...new Set([...row.after, ...lane.after])];
          const state = lane.stopped || strayed ? "held" : row.state;
          const now = yield* Clock.currentTimeMillis;
          const changed = yield* query(
            "KinQueuedSends.edit",
            sql`UPDATE kin_queued_sends SET body = ${input.body},
                mentions_json = ${encodeIds(mentions)}, agent_ids_json = ${encodeIds(forAgentIds)},
                after_json = ${encodeIds(after)}, state = ${state}, updated_at = ${now}
              WHERE org_id = ${orgId} AND queued_id = ${row.queuedId}
                AND state IN ('waiting', 'held')
              RETURNING 1`,
          );
          if (changed.length === 0) return yield* notFound;
          yield* told(row);
          return shown({ ...row, body: input.body, mentions, forAgentIds, state });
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
    holdLane: Effect.fn("KinQueuedSends.holdLane")(function* ({ orgId, wakeupId }) {
      const now = yield* Clock.currentTimeMillis;
      const held = yield* query(
        "KinQueuedSends.holdLane",
        sql<Changed>`UPDATE kin_queued_sends SET state = 'held', updated_at = ${now}
          WHERE org_id = ${orgId} AND state = 'waiting'
            AND chat_id IN (SELECT json_extract(e.json, '$.chatId') FROM kin_events e
              WHERE e.org_id = ${orgId} AND e.wakeup_id = ${wakeupId})
            AND EXISTS (SELECT 1 FROM kin_wakeups w, json_each(agent_ids_json) j
              WHERE w.org_id = ${orgId} AND w.wakeup_id = ${wakeupId} AND j.value = w.agent_id)
          RETURNING org_id AS "orgId", chat_id AS "chatId", member_id AS "memberId"`,
      );
      for (const row of held) yield* told(row);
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
