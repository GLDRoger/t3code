import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  updateComposerDraftSettings,
  type ComposerDraft,
} from "../../../state/use-composer-drafts";

type Enqueued =
  | {
      readonly _tag: "queued";
      readonly entry: { readonly clientMessageId: string };
      readonly saved: boolean;
    }
  | { readonly _tag: "full" | "too_long" };

/**
 * Hands what a chat's box held at Send (`sent`) to the outbox. The box keeps its words and files
 * until the outbox has the message on disk; then only what was sent leaves it, and what came in
 * meanwhile stays. A box that changed any other way is left as it is.
 */
export async function sendKinDraft(
  draftKey: string,
  sent: ComposerDraft,
  enqueue: () => Promise<Enqueued>,
  discard: (clientMessageId: string) => Promise<unknown>,
): Promise<"sent" | "refused" | "notSaved"> {
  const queued = await enqueue();
  if (queued._tag !== "queued") return "refused";
  if (!queued.saved) {
    // A restart would lose it, so it stays here instead; if it is already going out, both show.
    await discard(queued.entry.clientMessageId);
    return "notSaved";
  }
  const now = getComposerDraftSnapshot(draftKey);
  const ids = sent.attachments.map((attachment) => attachment.id);
  if (!now.text.startsWith(sent.text) || ids.some((id, at) => now.attachments[at]?.id !== id))
    return "sent";
  const typed = now.text.slice(sent.text.length);
  const added = now.attachments.slice(ids.length);
  clearComposerDraftContent(draftKey, { deferAttachmentCleanup: true });
  if (typed.length > 0) setComposerDraftText(draftKey, typed);
  appendComposerDraftAttachments(draftKey, added, { restore: true });
  // The clear drops an emptied draft's mark; back before any save, or a reload links its files.
  if (now.inlineReferences === false)
    updateComposerDraftSettings(draftKey, { inlineReferences: false });
  // The outbox entry owns the uploads now; only this device's copies are swept.
  scheduleUnusedComposerAttachmentCleanup(
    sent.attachments.map(
      ({ uploadedAttachmentId: _id, uploadEnvironmentId: _environment, ...local }) => local,
    ),
  );
  return "sent";
}
