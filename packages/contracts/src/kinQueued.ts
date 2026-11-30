import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, KinText, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  KIN_MESSAGE_BODY_MAX_LENGTH,
  KIN_MESSAGE_REFS_CAP,
  KinAgentId,
  KinChatError,
  KinChatId,
  KinMessage,
  KinMessageId,
  KinMessageRefInput,
} from "./kinChat.ts";

/**
 * A person's message waiting behind the agent's run in their direct chat; it goes by itself only
 * when that run finishes normally, and only its author sees it. With no such run, or in any other
 * chat, an add is refused with `KinChatError` `needs_send_now`, storing and posting nothing.
 */
export const KinQueuedId = TrimmedNonEmptyString.pipe(Schema.brand("KinQueuedId"));
export type KinQueuedId = typeof KinQueuedId.Type;

/** How many may wait per person per chat. */
export const KIN_QUEUED_MAX = 5;

const KinQueuedBody = KinText.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, {
    expected: "a non-blank message body",
  }),
  Schema.isMaxLength(KIN_MESSAGE_BODY_MAX_LENGTH),
);

/**
 * `agentId`: the chat's one agent, whom it waits for and goes to. `held`: its run ended any way but
 * a normal finish (a Stop, a timeout, a pause, a restart…) or the chat is no longer just the two
 * of them, so only its author's send moves it.
 */
export const KinQueuedMessage = Schema.Struct({
  queuedId: KinQueuedId,
  chatId: KinChatId,
  body: KinText.check(Schema.isMaxLength(KIN_MESSAGE_BODY_MAX_LENGTH)),
  replyTo: Schema.NullOr(KinMessageId),
  agentId: KinAgentId,
  state: Schema.Literals(["waiting", "held"]),
  createdAt: IsoDateTime,
});
export type KinQueuedMessage = typeof KinQueuedMessage.Type;

export const KinQueuedSubscribeInput = Schema.Struct({ chatId: KinChatId });
export type KinQueuedSubscribeInput = typeof KinQueuedSubscribeInput.Type;
/** The caller's own waiting and held messages in the chat, oldest first. */
export const KinQueuedList = Schema.Struct({ queued: Schema.Array(KinQueuedMessage) });
export type KinQueuedList = typeof KinQueuedList.Type;

/** As `KinMessagesSendInput`, words only: a message with files or mentions always goes now. */
export const KinQueuedAddInput = Schema.Struct({
  chatId: KinChatId,
  clientMessageId: TrimmedNonEmptyString,
  body: KinQueuedBody,
  replyTo: Schema.optional(KinMessageId),
  refs: Schema.optional(
    Schema.Array(KinMessageRefInput).check(Schema.isMaxLength(KIN_MESSAGE_REFS_CAP)),
  ),
});
export type KinQueuedAddInput = typeof KinQueuedAddInput.Type;
/** `sent` only on a retry whose client id already posted: an add itself never posts. */
export const KinQueuedAddResult = Schema.Union([
  Schema.TaggedStruct("queued", { queued: KinQueuedMessage }),
  Schema.TaggedStruct("sent", { message: KinMessage }),
]);
export type KinQueuedAddResult = typeof KinQueuedAddResult.Type;

/** An edit changes the words, nothing else. */
export const KinQueuedEditInput = Schema.Struct({
  chatId: KinChatId,
  queuedId: KinQueuedId,
  body: KinQueuedBody,
});
export type KinQueuedEditInput = typeof KinQueuedEditInput.Type;

export const KinQueuedRemoveInput = Schema.Struct({ chatId: KinChatId, queuedId: KinQueuedId });
export type KinQueuedRemoveInput = typeof KinQueuedRemoveInput.Type;
export const KinQueuedRemoveResult = Schema.Struct({});
export type KinQueuedRemoveResult = typeof KinQueuedRemoveResult.Type;

/**
 * Sends these now, in the order they were added; one already sent answers with its message. One
 * still open in a chat no longer just its author and that agent refuses all with `needs_send_now`.
 */
export const KinQueuedSendInput = Schema.Struct({
  chatId: KinChatId,
  queuedIds: Schema.Array(KinQueuedId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(KIN_QUEUED_MAX),
  ),
});
export type KinQueuedSendInput = typeof KinQueuedSendInput.Type;
export const KinQueuedSendResult = Schema.Struct({ messages: Schema.Array(KinMessage) });
export type KinQueuedSendResult = typeof KinQueuedSendResult.Type;

const KIN_QUEUED_WS_METHODS = {
  subscribe: "kin.queued.subscribe",
  add: "kin.queued.add",
  edit: "kin.queued.edit",
  remove: "kin.queued.remove",
  send: "kin.queued.send",
} as const;

const error = Schema.Union([KinChatError, EnvironmentAuthorizationError]);
export const KinQueuedRpcs = [
  Rpc.make(KIN_QUEUED_WS_METHODS.subscribe, {
    payload: KinQueuedSubscribeInput,
    success: KinQueuedList,
    error,
    stream: true,
  }),
  Rpc.make(KIN_QUEUED_WS_METHODS.add, {
    payload: KinQueuedAddInput,
    success: KinQueuedAddResult,
    error,
  }),
  Rpc.make(KIN_QUEUED_WS_METHODS.edit, {
    payload: KinQueuedEditInput,
    success: KinQueuedMessage,
    error,
  }),
  Rpc.make(KIN_QUEUED_WS_METHODS.remove, {
    payload: KinQueuedRemoveInput,
    success: KinQueuedRemoveResult,
    error,
  }),
  Rpc.make(KIN_QUEUED_WS_METHODS.send, {
    payload: KinQueuedSendInput,
    success: KinQueuedSendResult,
    error,
  }),
] as const;
