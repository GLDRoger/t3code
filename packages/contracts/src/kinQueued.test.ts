import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  KIN_QUEUED_MAX,
  KinQueuedAddInput,
  KinQueuedAddResult,
  KinQueuedEditInput,
  KinQueuedSendInput,
} from "./kinQueued.ts";

const at = "2026-11-30T09:00:00.000Z";
const queued = {
  queuedId: "q-1",
  chatId: "chat-1",
  body: "After that, check the invented invoice.",
  mentions: [],
  replyTo: null,
  forAgentIds: ["agent-1"],
  state: "waiting",
  createdAt: at,
};
const message = {
  orgId: "org-1",
  chatId: "chat-1",
  messageId: "message-1",
  seq: 1,
  author: { _tag: "human", personId: "person-1", memberId: "member-1" },
  authorRole: "owner",
  kind: "text",
  body: queued.body,
  intent: null,
  mentions: [],
  replyTo: null,
  widgetId: null,
  floorRunId: null,
  status: "posted",
  sentBy: null,
  createdAt: at,
  editedAt: null,
};
const decodeAdd = Schema.decodeSync(KinQueuedAddInput);
const decodeAddResult = Schema.decodeUnknownSync(KinQueuedAddResult);
const checks = {
  add: Schema.decodeUnknownExit(KinQueuedAddInput),
  edit: Schema.decodeUnknownExit(KinQueuedEditInput),
  send: Schema.decodeUnknownExit(KinQueuedSendInput),
  addResult: Schema.decodeUnknownExit(KinQueuedAddResult),
};
const accepts = (check: keyof typeof checks, value: unknown) =>
  checks[check](value)._tag === "Success";

describe("kinQueued", () => {
  it("refuses a blank body to add or edit, and keeps markdown whitespace", () => {
    const add = { chatId: "chat-1", clientMessageId: "client-1", body: "  \n " };
    expect(accepts("add", add)).toBe(false);
    expect(accepts("edit", { chatId: "chat-1", queuedId: "q-1", body: "\t" })).toBe(false);
    expect(decodeAdd({ ...add, body: "  - one\n" }).body).toBe("  - one\n");
  });

  it("sends one to five at a time", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `q-${i + 1}`);
    expect(KIN_QUEUED_MAX).toBe(5);
    expect(accepts("send", { chatId: "chat-1", queuedIds: ids(0) })).toBe(false);
    expect(accepts("send", { chatId: "chat-1", queuedIds: ids(5) })).toBe(true);
    expect(accepts("send", { chatId: "chat-1", queuedIds: ids(6) })).toBe(false);
  });

  it("answers an add as waiting or as the message it sent", () => {
    expect(decodeAddResult({ _tag: "queued", queued })._tag).toBe("queued");
    const sent = decodeAddResult({ _tag: "sent", message });
    expect(sent._tag === "sent" && sent.message.messageId).toBe("message-1");
    expect(accepts("addResult", { _tag: "queued", queued: { ...queued, state: "sent" } })).toBe(
      false,
    );
  });
});
