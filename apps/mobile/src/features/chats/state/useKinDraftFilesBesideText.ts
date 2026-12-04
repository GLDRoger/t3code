import { useEffect } from "react";

import {
  updateComposerDraftSettings,
  type ComposerDraft,
} from "../../../state/use-composer-drafts";

/**
 * A Kin box keeps its files beside the text, never as links in it. Marking its draft so tells the
 * store not to add links on reload and never to drop a file when the words change.
 */
export function useKinDraftFilesBesideText(draftKey: string, draft: ComposerDraft) {
  const unmarked = draft.attachments.length > 0 && draft.inlineReferences !== false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the stored draft once it holds files: a pick, a failed send's return, or a draft loaded after mount
  useEffect(() => {
    if (unmarked) updateComposerDraftSettings(draftKey, { inlineReferences: false });
  }, [unmarked, draftKey]);
}
