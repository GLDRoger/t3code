import type { ChatAttachment, OrchestrationV2Command } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { normalizeAttachmentRelativePath } from "../../attachmentPaths.ts";

export const KIN_ATTACHMENT_ID_PREFIX = "kin-chat-";

/** Matched on the name the file is found by, so case and `./` tricks name the same file. */
export function isKinAttachmentId(attachmentId: string): boolean {
  const normalized = normalizeAttachmentRelativePath(attachmentId)?.toLowerCase();
  return normalized?.startsWith(KIN_ATTACHMENT_ID_PREFIX) ?? false;
}

export const checkReservedAttachments = Effect.fn("AttachmentClaims.refuseKinAttachments")(
  function* <E>(attachments: readonly ChatAttachment[], refuse: () => Effect.Effect<never, E>) {
    if (attachments.some(({ id }) => isKinAttachmentId(id))) return yield* refuse();
  },
);

export const commandAttachments = (command: OrchestrationV2Command) => [
  ...("attachments" in command ? (command.attachments ?? []) : []),
  ...("attachmentsByQuestionId" in command
    ? Object.values(command.attachmentsByQuestionId ?? {}).flat()
    : []),
];
