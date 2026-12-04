import type { KinDocDetail } from "@t3tools/contracts";

import * as Dialog from "../../../components/ui/Dialog";
import { useKinDocLabelAction } from "./useKinDocs";
import type { KinWorkTarget } from "./useKinWork";

/** Raising or lowering a doc's private label from its menu, after a yes, and any refusal. */
export function useKinDocLabel(target: KinWorkTarget, doc: KinDocDetail) {
  const { action, problem, dismiss, apply } = useKinDocLabelAction(target, doc);
  return {
    action,
    problem,
    dismiss,
    ask: () =>
      action === null
        ? undefined
        : Dialog.confirm({
            title: action.title,
            message: action.detail,
            confirmText: action.label,
            onConfirm: () => void apply(),
          }),
  };
}
