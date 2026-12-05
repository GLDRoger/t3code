import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { isHeicImageFile } from "@t3tools/shared/attachmentKind";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import { fitBillPhotoSize } from "@t3tools/shared/kinBillPhotoSize";

import { readImageColorSpace } from "../lib/imageCanvas";
import {
  type CompressImageFileResult,
  encodeWithinBudget,
  encodeHeicImage,
  FALLBACK_SCALE_STEPS,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  readPixelsAsDisplayP3,
} from "../lib/imageCompression";
import { kinReencodedPhotoFile } from "./kinPhotoReencode";

async function encodeBillPhoto(
  file: File,
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  reinterpretDisplayP3 = false,
): Promise<CompressImageFileResult> {
  const size = fitBillPhotoSize(bitmap, file.size) ?? bitmap;
  const budget = Math.floor(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;
  for (const scale of [1, ...FALLBACK_SCALE_STEPS]) {
    const target = {
      width: Math.max(1, Math.floor(size.width * scale)),
      height: Math.max(1, Math.floor(size.height * scale)),
    };
    const corrected = reinterpretDisplayP3
      ? await readPixelsAsDisplayP3(bitmap, target)
      : undefined;
    if (reinterpretDisplayP3 && corrected === undefined) return { ok: false, reason: "unreadable" };
    try {
      const encoded = await encodeWithinBudget(
        corrected ?? bitmap,
        colorSpace,
        Infinity,
        budget,
        "image/jpeg",
        { size: target },
      );
      if (encoded)
        return {
          ok: true,
          file: kinReencodedPhotoFile(file, encoded.blob),
          recompressed: true,
          imageSize: target,
        };
    } finally {
      corrected?.close();
    }
  }
  return { ok: false, reason: "too-large" };
}

export async function prepareImageForBill(file: File): Promise<CompressImageFileResult> {
  if (file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return { ok: false, reason: "too-large" };
  if (isHeicImageFile(file)) {
    return encodeHeicImage(file, (bitmap, colorSpace, reinterpretDisplayP3) =>
      encodeBillPhoto(file, bitmap, colorSpace, reinterpretDisplayP3),
    );
  }
  if (!isProviderSendTurnSupportedImageMimeType(file.type))
    return { ok: false, reason: "unreadable" };
  let bitmap: ImageBitmap | undefined;
  try {
    const header = readImageDimensions(
      new Uint8Array(await file.slice(0, IMAGE_DIMENSIONS_HEADER_BYTES).arrayBuffer()),
    );
    if (header && fitBillPhotoSize(header, file.size) === null)
      return { ok: true, file, recompressed: false };
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    if (fitBillPhotoSize(bitmap, file.size) === null)
      return { ok: true, file, recompressed: false };
    return await encodeBillPhoto(file, bitmap, await readImageColorSpace(file));
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    bitmap?.close();
  }
}
