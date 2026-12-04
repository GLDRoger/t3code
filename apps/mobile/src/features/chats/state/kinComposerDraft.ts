import type { ComposerDraft } from "../../../state/use-composer-drafts";

/**
 * A box that keeps files beside its text loses a file without losing a word: only the records
 * that pointed at it go, even when words the person pasted still name one.
 */
export function kinDraftWithoutFile(draft: ComposerDraft, id: string): ComposerDraft {
  const records = draft.context?.records.filter(
    (record) => !("attachmentId" in record) || record.attachmentId !== id,
  );
  return {
    ...draft,
    context: records === undefined || records.length === 0 ? undefined : { version: 1, records },
    attachments: draft.attachments.filter((attachment) => attachment.id !== id),
  };
}
