import * as image from "./image.ts";
import * as mediaPreview from "./mediaPreview.ts";

type ComposerAttachmentFileKind = "image" | "file" | "unsupported-image";

const HEIC_IMAGE_MIME_TYPE = /^image\/hei(?:c|f)$/i;
const HEIC_IMAGE_EXTENSION = /\.(?:heic|heif)$/i;

/** Finder and some browsers omit the MIME type when dragging HEIC photos. */
export function isHeicImageFile(file: { readonly name: string; readonly type: string }): boolean {
  return (
    HEIC_IMAGE_MIME_TYPE.test(file.type) ||
    ((file.type === "" || file.type.toLowerCase() === "application/octet-stream") &&
      HEIC_IMAGE_EXTENSION.test(file.name))
  );
}

export function isDngFile(file: { readonly name: string; readonly type: string }): boolean {
  const mimeType = file.type.split(";", 1)[0]?.trim().toLowerCase();
  return (
    file.name.toLowerCase().endsWith(".dng") ||
    mimeType === "image/dng" ||
    mimeType === "image/x-dng" ||
    mimeType === "image/x-adobe-dng"
  );
}

export function inferComposerImageMimeType(file: {
  readonly name: string;
  readonly type: string;
}): string | null {
  const mimeType = file.type.toLowerCase();
  if (mimeType !== "" && mimeType !== "application/octet-stream") return null;
  // The composer rejects whitespace in the extension, which imageMimeType trims.
  const dotIndex = file.name.lastIndexOf(".");
  const extension = file.name.slice(dotIndex + 1);
  if (dotIndex <= 0 || extension.trim() !== extension) return null;
  return image.imageMimeType?.({ name: file.name, mimeType: "" }) ?? null;
}

export function classifyComposerAttachmentFile(file: {
  readonly name: string;
  readonly type: string;
}): ComposerAttachmentFileKind {
  if (image.isSvgAttachment?.({ name: file.name, mimeType: file.type }) || isDngFile(file))
    return "file";
  if (isHeicImageFile(file) || inferComposerImageMimeType(file)) return "image";

  const mimeType = file.type.toLowerCase();
  if (!mimeType.startsWith("image/")) return "file";
  if (image.imageMimeType?.({ name: file.name, mimeType }) === mimeType) return "image";
  // These can be previewed as files, but providers must not receive them as images.
  return mediaPreview.isWorkspaceImagePreviewPath?.(file.name) ? "file" : "unsupported-image";
}

export const unsupportedImageAttachmentMessage = (name: string) =>
  `'${name}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`;
