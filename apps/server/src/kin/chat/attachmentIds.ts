import { normalizeAttachmentRelativePath } from "../../attachmentPaths.ts";

export const KIN_ATTACHMENT_ID_PREFIX = "kin-chat-";

/** Matched on the name the file is found by, so case and `./` tricks name the same file. */
export function isKinAttachmentId(attachmentId: string): boolean {
  const normalized = normalizeAttachmentRelativePath(attachmentId)?.toLowerCase();
  return normalized?.startsWith(KIN_ATTACHMENT_ID_PREFIX) ?? false;
}
