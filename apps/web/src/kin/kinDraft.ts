import {
  kinComposerDraftGoesWith,
  kinComposerDraftKey,
  kinDraftJoin,
  kinDraftPrefill,
  KIN_COMPOSER_DRAFT_PREFIX,
} from "@t3tools/client-runtime/kin/kinDraft";
import type { EnvironmentId } from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";

import {
  type ComposerThreadDraftState,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { ensureInlineContextReferences } from "../lib/composerContextReferences";
import { fileContextReference } from "../lib/composerContextRecords";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** A Kin chat's words and files sit in T3's composer drafts, which outlast a reload, as on the phone. */
export const kinAttachmentTarget = (draftKey: string) =>
  DraftId.make(kinComposerDraftKey(draftKey));

/**
 * The words a person typed in a Kin box. Kin attaches files without inline links, but T3's store
 * appends one per file when it restores a saved draft; the box has no chips, so those are cut off
 * again. Only a tail the restore would have appended goes, so pasted links and spacing stay.
 */
function kinTypedDraftText(
  draft: Pick<ComposerThreadDraftState, "prompt" | "files"> | undefined,
): string {
  if (draft === undefined) return "";
  const { prompt, files } = draft;
  if (files.length === 0 || !prompt.includes("](t3-context:")) return prompt;
  const occurrences = collectComposerContextReferences(prompt);
  const linked = new Set<string>(occurrences.map((occurrence) => occurrence.contextId));
  // Files attached since the restore have no link, and the restore never added one for them.
  const references = files
    .map(fileContextReference)
    .filter((reference) => linked.has(reference.contextId));
  const own = new Set(references.map((reference) => reference.contextId));
  for (const occurrence of occurrences) {
    if (!own.has(occurrence.contextId)) continue;
    // The restore puts a space before a link only when the words end without one.
    const cuts = prompt[occurrence.start - 1] === " " ? [occurrence.start - 1] : [];
    for (const cut of [...cuts, occurrence.start]) {
      const typed = prompt.slice(0, cut);
      if (ensureInlineContextReferences(typed, references) === prompt) return typed;
    }
  }
  return prompt;
}

const draftText = (state: ReturnType<typeof useComposerDraftStore.getState>, draftKey: string) =>
  kinTypedDraftText(state.draftsByThreadKey[kinComposerDraftKey(draftKey)]);

export const kinDraftAtom = Atom.family((key: string) =>
  Atom.writable(
    (get) => {
      get.addFinalizer(
        useComposerDraftStore.subscribe((state, previous) => {
          const text = draftText(state, key);
          if (text !== draftText(previous, key)) get.setSelf(text);
        }),
      );
      return draftText(useComposerDraftStore.getState(), key);
    },
    (_ctx, text: string) =>
      useComposerDraftStore.getState().setPrompt(kinAttachmentTarget(key), text),
  ).pipe(Atom.keepAlive, Atom.withLabel("kin:draft")),
);

/** A picture or file still being written to storage, or a file, would not come back whole. */
export function hasUnsentKinDraft(): boolean {
  for (const [key, draft] of Object.entries(useComposerDraftStore.getState().draftsByThreadKey)) {
    if (!key.startsWith(KIN_COMPOSER_DRAFT_PREFIX)) continue;
    if (draft.prompt.trim().length > 0 || draft.images.length + draft.files.length > 0) return true;
  }
  return false;
}
export { kinDraftKey } from "@t3tools/client-runtime/kin/kinDraft";

/** A host removed from this browser takes its unsent drafts with it (`kinDraftGoesWith`). */
export function clearKinDraftsEnvironment(environmentId: EnvironmentId) {
  const store = useComposerDraftStore.getState();
  for (const key of Object.keys(store.draftsByThreadKey)) {
    if (kinComposerDraftGoesWith(key, environmentId)) store.clearComposerContent(DraftId.make(key));
  }
}

/** Readies a message in a chat's box for the owner to send, unless it is already there. */
export function prefillKinDraft(
  environmentId: EnvironmentId,
  orgId: string,
  chatId: string,
  body: string,
) {
  const atom = kinDraftAtom(`${environmentId}:${orgId}:${chatId}`);
  appAtomRegistry.set(atom, kinDraftPrefill(appAtomRegistry.get(atom), body));
}

/** Puts an unsent body back in the draft, ahead of anything typed since. */
export function restoreDraft(key: string, body: string) {
  const atom = kinDraftAtom(key);
  appAtomRegistry.set(atom, kinDraftJoin(appAtomRegistry.get(atom), body));
}
