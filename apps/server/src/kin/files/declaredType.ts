import type { ChatAttachment } from "@t3tools/contracts";

export const mimeOf = ({ mimeType }: Pick<ChatAttachment, "mimeType">) =>
  mimeType.toLowerCase().split(";", 1)[0]?.trim() ?? "";

export const isPdf = (file: Pick<ChatAttachment, "mimeType" | "name">) =>
  mimeOf(file) === "application/pdf" || file.name.split(".").at(-1)?.toLowerCase() === "pdf";
