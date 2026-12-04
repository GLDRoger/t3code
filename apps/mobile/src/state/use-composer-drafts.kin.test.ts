import { describe, expect, it } from "@effect/vitest";
import { ComposerContextId, EnvironmentId, type FileContextRecord } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { onTestFinished, vi } from "vite-plus/test";

const storage = vi.hoisted(() => {
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  return {
    remove: vi.fn(async (_uri: string) => undefined),
    releaseUploads: vi.fn(async (_environmentId: string, _ids: ReadonlyArray<string>) => undefined),
    read: () => document,
    save(value: unknown) {
      document = JSON.stringify(value);
    },
    Directory: class {
      create() {}
    },
    File: class {
      exists = true;
      parentDirectory = null;
      name = "drafts.json";
      create() {}
      moveSync() {}
      async text() {
        return document;
      }
      write(value: string) {
        document = value;
      }
    },
  };
});

vi.mock("expo-file-system", () => ({
  Directory: storage.Directory,
  File: storage.File,
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("../lib/composerImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/composerImages")>()),
  removePersistedComposerAttachmentFile: storage.remove,
}));
vi.mock("../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: storage.releaseUploads,
}));
vi.mock("../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: async () => [],
}));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("./assets", () => ({ assetEnvironment: {} }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));

import { createKinOutbox } from "@t3tools/client-runtime/kin/kinOutbox";
import { KinChatId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { kinDraftKey } from "../features/chats/state/kinDraftKey";
import { sendKinDraft } from "../features/chats/state/kinSendDraft";
import { appAtomRegistry } from "./atom-registry";
import { queuedEditDraftKey } from "./queued-edit-draft-key";
import { threadOutboxManager } from "./thread-outbox";
import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  composerCloudDraftsAtom,
  composerDraftsAtom,
  decodePersistedComposerState,
  flushComposerDrafts,
  getComposerDraftSnapshot,
  releaseUnusedComposerAttachmentFiles,
  removeComposerDraftAttachment,
  resetComposerDraftsLoadState,
  setComposerDraftText,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

const host = EnvironmentId.make("6f1d2c3b-0000-4000-8000-00000000a11e");
const key = kinDraftKey(host, "org-1", "chat-1");
const pdf = (id: string, name: string) => ({
  type: "file" as const,
  id,
  name,
  mimeType: "application/pdf",
  sizeBytes: 10,
  fileUri: `file:///documents/t3-composer-attachments/${id}.pdf`,
});
const quote = pdf("quote", "lantern-quote.pdf");
// Uploaded already: the pending upload is the other thing a wrong cleanup would release.
const receipt = {
  ...pdf("receipt", "march-receipt.pdf"),
  uploadedAttachmentId: "up-1",
  uploadEnvironmentId: host,
};
const record = (file: ReturnType<typeof pdf>): FileContextRecord => ({
  version: 1,
  contextId: ComposerContextId.make(file.id),
  kind: "file",
  label: file.name,
  attachmentId: file.id,
  name: file.name,
  mimeType: file.mimeType,
  sizeBytes: file.sizeBytes,
});
const link = (file: ReturnType<typeof pdf>) => formatComposerContextReference(record(file));
const context = (files: ReadonlyArray<ReturnType<typeof pdf>>) => ({
  version: 1 as const,
  records: files.map(record),
});

/** Both ways a saved draft is read back must agree, and a second read changes nothing. */
const reload = (draftKey: string, draft: object) => {
  const live = decodePersistedComposerState({ schemaVersion: 1, drafts: { [draftKey]: draft } })
    .drafts[draftKey];
  const archived = decodePersistedComposerState({
    schemaVersion: 1,
    drafts: {},
    signedOutDrafts: { account: { drafts: { [draftKey]: draft }, queuedMessages: [] } },
  }).cloudDrafts.signedOut.account?.drafts[draftKey];
  expect(archived).toEqual(live);
  expect(
    decodePersistedComposerState({ schemaVersion: 1, drafts: { [draftKey]: live } }).drafts[
      draftKey
    ],
  ).toEqual(live);
  return live;
};

const setup = () => {
  const outbox = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
  onTestFinished(async () => {
    await flushComposerDrafts();
    outbox.mockRestore();
    resetComposerDraftsLoadState();
    storage.save({ schemaVersion: 1, drafts: {} });
    appAtomRegistry.set(composerDraftsAtom, {});
    appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
    storage.remove.mockClear();
    storage.releaseUploads.mockClear();
  });
};

/** Saves `draft` as the app last left it, then opens the app on it. */
const reopen = async (draft: object) => {
  storage.save({ schemaVersion: 1, drafts: { [key]: draft } });
  resetComposerDraftsLoadState();
  appAtomRegistry.set(composerDraftsAtom, {});
  await waitForComposerDraftsLoaded();
};

describe("a draft whose box keeps files out of the text, read back after the app reopens", () => {
  it.each([
    ["one file and words", "Rent for March", [quote]],
    ["two files and words on two lines", "Rent for March\nand the deposit ", [quote, receipt]],
    ["two files and nothing typed", "", [quote, receipt]],
  ])("gains no link and no record: %s", (_name, text, files) => {
    const draft = { text, attachments: files, inlineReferences: false };
    expect(reload(key, draft)).toEqual(draft);
  });

  it("keeps the mark through a save and a reopen", async () => {
    setup();
    await waitForComposerDraftsLoaded();
    setComposerDraftText(key, "Rent");
    appendComposerDraftAttachments(key, [quote]);
    updateComposerDraftSettings(key, { inlineReferences: false });
    await flushComposerDrafts();
    const saved = { text: "Rent", attachments: [quote], inlineReferences: false };
    expect(JSON.parse(storage.read()).drafts).toEqual({ [key]: saved });
    await reopen(saved);
    expect(getComposerDraftSnapshot(key)).toEqual(saved);
  });
});

describe("a marked draft that already holds an old link keeps every file", () => {
  // As phones saved them before the fix: the reload's links and records, then the mark.
  const damaged = {
    text: `Rent ${link(quote)} for March ${link(receipt)} `,
    attachments: [quote, receipt],
    context: context([quote, receipt]),
    inlineReferences: false,
  };
  it.each([
    ["the link at the end deleted", `Rent ${link(quote)} for March `],
    ["the link mid-sentence deleted", `Rent for March ${link(receipt)} `],
    ["every word cleared", ""],
    ["the words replaced", "Only the deposit"],
  ])("%s", async (_name, edited) => {
    setup();
    await reopen(damaged);
    // Not repaired: the old words stay as they were saved.
    expect(getComposerDraftSnapshot(key).text).toBe(damaged.text);

    setComposerDraftText(key, edited);
    // The real owner check the edit's cleanup runs: no draft lets go, so nothing is deleted.
    await releaseUnusedComposerAttachmentFiles([quote, receipt]);
    expect(storage.remove).not.toHaveBeenCalled();
    expect(storage.releaseUploads).not.toHaveBeenCalled();
    expect(getComposerDraftSnapshot(key).attachments).toEqual([quote, receipt]);
    await flushComposerDrafts();
    expect(JSON.parse(storage.read()).drafts[key]).toMatchObject({
      text: edited,
      attachments: [quote, receipt],
      inlineReferences: false,
    });
  });

  it("lets a tile's remove take exactly that file", async () => {
    setup();
    await reopen(damaged);
    removeComposerDraftAttachment(key, receipt.id);
    expect(getComposerDraftSnapshot(key).attachments).toEqual([quote]);
    // The remove's own scheduled sweep and this one may both get there; only `receipt` goes.
    await releaseUnusedComposerAttachmentFiles([quote, receipt]);
    expect(new Set(storage.remove.mock.calls.flat())).toEqual(new Set([receipt.fileUri]));
    expect(new Set(storage.releaseUploads.mock.calls.flat(2))).toEqual(
      new Set([host, receipt.uploadedAttachmentId]),
    );
  });

  // Words a person pasted that happen to name an old record are still theirs; T3's chip goes whole.
  const pasted = `before [words I pasted myself](t3-context://v1/file/quote) after ${link(receipt)}`;
  it.each([
    ["the marked box cuts no word", { inlineReferences: false }, pasted],
    ["T3's box, unmarked, takes the chip as before", {}, `before  after ${link(receipt)}`],
  ])("a tile's remove over an old record: %s", async (_name, mark, text) => {
    setup();
    const { inlineReferences: _mark, ...unmarked } = damaged;
    await reopen({ ...unmarked, ...mark, text: pasted });
    removeComposerDraftAttachment(key, quote.id);
    expect(getComposerDraftSnapshot(key)).toEqual({
      ...mark,
      text,
      attachments: [receipt],
      context: context([receipt]),
    });
  });

  it("sends every file after the words were cleared, and lets them go only then", async () => {
    setup();
    await reopen(damaged);
    setComposerDraftText(key, "");
    // What both boxes' Send reads and uploads.
    const sent = getComposerDraftSnapshot(key).attachments;
    expect(sent).toEqual([quote, receipt]);
    clearComposerDraftContent(key, { deferAttachmentCleanup: true });
    await releaseUnusedComposerAttachmentFiles(sent);
    expect(storage.remove.mock.calls).toEqual([[quote.fileUri], [receipt.fileUri]]);
  });
});

describe("a draft no box marked is read back as T3 reads it", () => {
  const environment = "6f1d2c3b-0000-4000-8000-0000000000e2";
  it.each([
    ["an Avalon Flow chat's, saved before the mark", key],
    ["an Avalon Flow Ask field's", kinDraftKey(host, "org-1", "ask-widget-1-input-1")],
    ["one whose key starts kin:", "kin:thread"],
    ["a coding thread's", `${environment}:thread-1`],
    ["a new task's", "new-task:draft-42"],
    ["a pending task's", "pending-task:message-1"],
    ["a question attachment's", `${environment}:question-request-1`],
  ])("%s", (_name, draftKey) => {
    expect(reload(draftKey, { text: "Read", attachments: [quote] })).toEqual({
      text: `Read ${link(quote)} `,
      attachments: [quote],
      context: context([quote]),
    });
  });

  it("a queued edit's, kept only in a signed-out archive", () => {
    const draftKey = queuedEditDraftKey(`${environment}:thread-1`, "run-1");
    const decoded = decodePersistedComposerState({
      schemaVersion: 1,
      drafts: { [draftKey]: { text: "Read", attachments: [quote] } },
      signedOutDrafts: {
        account: {
          drafts: { [draftKey]: { text: "Read", attachments: [quote] } },
          queuedMessages: [],
        },
      },
    });
    expect(decoded.drafts).toEqual({});
    expect(decoded.cloudDrafts.signedOut.account?.drafts[draftKey]).toEqual({
      text: `Read ${link(quote)} `,
      attachments: [quote],
      context: context([quote]),
    });
  });

  it("drops a file when its link is deleted, as before", async () => {
    setup();
    await reopen({ text: "Read", attachments: [quote] });
    setComposerDraftText(key, "Read");
    expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
    await releaseUnusedComposerAttachmentFiles([quote]);
    expect(new Set(storage.remove.mock.calls.flat())).toEqual(new Set([quote.fileUri]));
  });
});

describe("a chat's Send keeps the box until the outbox has the message on disk", () => {
  const typed = "  Rent for March \n";
  const late = pdf("late", "april-receipt.pdf");
  /** The real outbox over a disk that may be full, and a Send of what the box holds now. */
  const send = (disk: { full: boolean }, maxEntries = 200) => {
    let saved = JSON.stringify({ version: 1, entries: [] });
    const registry = AtomRegistry.make();
    const outbox = createKinOutbox({
      registry,
      storage: {
        load: async () => saved,
        save: async (next) => {
          if (disk.full) throw new Error("disk full");
          saved = next;
        },
      },
      send: async () => ({ _tag: "offline" }),
      identity: () => "person-rhea",
      makeId: () => "client-1",
      maxEntries,
      warn: () => undefined,
    });
    const chatId = KinChatId.make("chat-1");
    const unsent = () => registry.get(outbox.chatAtom(host, chatId)).length;
    return {
      outbox,
      unsent,
      run: (sent: ReturnType<typeof getComposerDraftSnapshot>) =>
        sendKinDraft(
          key,
          sent,
          () => outbox.enqueue({ environmentId: host, chatId, body: sent.text.trim() }),
          outbox.discard,
        ),
    };
  };
  const fill = async () => {
    setup();
    await waitForComposerDraftsLoaded();
    setComposerDraftText(key, typed);
    appendComposerDraftAttachments(key, [quote]);
    updateComposerDraftSettings(key, { inlineReferences: false });
    return getComposerDraftSnapshot(key);
  };

  it.each([
    ["the disk is full", { full: true }, 200, "notSaved"],
    ["the outbox is full", { full: false }, 0, "refused"],
  ] as const)("%s: every word and file stays, none swept", async (_name, disk, cap, outcome) => {
    const sent = await fill();
    const outbox = send(disk, cap);
    expect(await outbox.run(sent)).toBe(outcome);
    expect(outbox.unsent()).toBe(0);
    expect(getComposerDraftSnapshot(key)).toEqual(sent);
    await releaseUnusedComposerAttachmentFiles([quote]);
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("once kept, takes only what was sent: words and a file added while it uploaded stay", async () => {
    const sent = await fill();
    // Readied by an Ask while the upload ran.
    setComposerDraftText(key, `${typed}And April?`);
    appendComposerDraftAttachments(key, [late]);
    const outbox = send({ full: false });
    expect(await outbox.run(sent)).toBe("sent");
    expect(outbox.unsent()).toBe(1);
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: "And April?",
      attachments: [late],
    });
    // The send's own scheduled sweep and this one may both get there; only `quote` goes.
    await releaseUnusedComposerAttachmentFiles([quote, late]);
    expect(new Set(storage.remove.mock.calls.flat())).toEqual(new Set([quote.fileUri]));
  });

  it("what stays after a Send keeps the mark, so a reopen and new words keep its file", async () => {
    setup();
    await reopen({ text: "March", attachments: [quote], inlineReferences: false });
    const sent = getComposerDraftSnapshot(key);
    const { outbox } = send({ full: false });
    const outcome = await sendKinDraft(
      key,
      sent,
      () => {
        // A Bills share lands while the outbox writes.
        setComposerDraftText(key, "March then April");
        appendComposerDraftAttachments(key, [late]);
        return outbox.enqueue({
          environmentId: host,
          chatId: KinChatId.make("chat-1"),
          body: "March",
        });
      },
      async () => null,
    );
    expect(outcome).toBe("sent");
    // Saved before the box's own hook could mark it again, then the app reopens on what was saved.
    await flushComposerDrafts();
    resetComposerDraftsLoadState();
    appAtomRegistry.set(composerDraftsAtom, {});
    await waitForComposerDraftsLoaded();
    const remainder = { text: " then April", attachments: [late], inlineReferences: false };
    expect(getComposerDraftSnapshot(key)).toEqual(remainder);
    setComposerDraftText(key, "April revised");
    expect(getComposerDraftSnapshot(key)).toEqual({ ...remainder, text: "April revised" });
    await releaseUnusedComposerAttachmentFiles([quote, late]);
    expect(storage.remove.mock.calls.flat()).not.toContain(late.fileUri);
  });

  it("a message a delivery already took is sent: the box lets it go, though the first save failed", async () => {
    setup();
    await reopen({ text: " Paid March ", attachments: [quote], inlineReferences: false });
    const sent = getComposerDraftSnapshot(key);
    const registry = AtomRegistry.make();
    const chatId = KinChatId.make("chat-1");
    const olderInFlight = Promise.withResolvers<void>();
    const olderReply = Promise.withResolvers<void>();
    const newSaveHeld = Promise.withResolvers<void>();
    const newSaveFails = Promise.withResolvers<void>();
    const newTaken = Promise.withResolvers<void>();
    const posted: Array<string> = [];
    let held = false;
    let id = 0;
    const outbox = createKinOutbox({
      registry,
      identity: () => "person-rhea",
      makeId: () => `client-${++id}`,
      warn: () => undefined,
      storage: {
        load: async () => null,
        save: async (value) => {
          if (held || !value.includes("client-2")) return;
          held = true;
          newSaveHeld.resolve();
          await newSaveFails.promise;
          throw new Error("disk full");
        },
      },
      send: async (entry) => {
        posted.push(entry.clientMessageId);
        if (entry.clientMessageId === "client-1") {
          olderInFlight.resolve();
          await olderReply.promise;
        }
        return { _tag: "offline" };
      },
    });
    onTestFinished(
      registry.subscribe(outbox.chatAtom(host, chatId), (rows) => {
        if (rows.some((row) => row.clientMessageId === "client-2" && row.state === "sending"))
          newTaken.resolve();
      }),
    );
    await outbox.enqueue({ environmentId: host, chatId, body: "Older" });
    const delivering = outbox.deliver(host);
    await olderInFlight.promise;
    const sending = sendKinDraft(
      key,
      sent,
      () => outbox.enqueue({ environmentId: host, chatId, body: sent.text.trim() }),
      outbox.discard,
    );
    await newSaveHeld.promise;
    // The chat's stream already carried the older message, so the loop moves on to the new one.
    outbox.forgetEchoed(new Set(["client-1"]));
    olderReply.resolve();
    await newTaken.promise;
    newSaveFails.resolve();
    expect(await sending).toBe("sent");
    await delivering;
    expect(posted).toEqual(["client-1", "client-2"]);
    expect(getComposerDraftSnapshot(key)).toEqual({ text: "", attachments: [] });
    await releaseUnusedComposerAttachmentFiles([quote]);
    expect(storage.remove.mock.calls.flat()).toContain(quote.fileUri);
  });
});
