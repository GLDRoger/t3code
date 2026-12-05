/** The parts of a saved draft this reads; named here so the draft store can import this file. */
interface DraftWithFiles {
  readonly context?: { readonly version: 1; readonly records: ReadonlyArray<object> } | undefined;
  readonly attachments: ReadonlyArray<{ readonly id: string }>;
}

/**
 * A box that keeps files beside its text loses a file without losing a word: only the records
 * that pointed at it go, even when words the person pasted still name one.
 */
export function kinDraftWithoutFile<Draft extends DraftWithFiles>(draft: Draft, id: string): Draft {
  const records = draft.context?.records.filter(
    (record) => !("attachmentId" in record) || record.attachmentId !== id,
  );
  return {
    ...draft,
    context: records === undefined || records.length === 0 ? undefined : { version: 1, records },
    attachments: draft.attachments.filter((attachment) => attachment.id !== id),
  };
}
