import { readImageColorSpace } from "../lib/imageCanvas";
import {
  canRecompress,
  encodeWithinBudget,
  fileNameForMimeType,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
} from "../lib/imageCompression";

export function kinReencodedPhotoFile(file: File, blob: Blob): File {
  return new File([blob], fileNameForMimeType(file.name || "image", blob.type), {
    type: blob.type,
    lastModified: file.lastModified,
  });
}

export async function kinPhotoReencode(
  file: File,
  quality: number,
  maxEdge: number | null,
): Promise<File | null> {
  if (!canRecompress() || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return null;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const encoded = await encodeWithinBudget(
      bitmap,
      await readImageColorSpace(file),
      maxEdge ?? Infinity,
      Infinity,
      "image/jpeg",
      { quality },
    );
    return encoded && kinReencodedPhotoFile(file, encoded.blob);
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
