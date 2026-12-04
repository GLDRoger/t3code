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
 * until the outbox has the message on disk or a delivery took it; then only what was sent leaves
 * it, and what came in meanwhile stays. A box that changed any other way is left as it is.
 */
export async function sendKinDraft(
  draftKey: string,
  sent: ComposerDraft,
  enqueue: () => Promise<Enqueued>,
  discard: (clientMessageId: string) => Promise<string | null>,
): Promise<"sent" | "refused" | "notSaved"> {
  const queued = await enqueue();
  if (queued._tag !== "queued") return "refused";
  // Unsaved, a restart would lose it, so it is withdrawn and stays here; one a delivery already
  // took can't be, so it is sent as any other.
  if (!queued.saved && (await discard(queued.entry.clientMessageId)) !== null) return "notSaved";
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
