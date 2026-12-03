import { describe, expect, it, vi } from "vite-plus/test";

import { kinPhotoReencode } from "./kinPhotoReencode";

describe("kinPhotoReencode", () => {
  it.each([
    [null, { width: 3000, height: 2250 }],
    [2400, { width: 2400, height: 1800 }],
  ])("re-encodes a prepared PNG at the requested quality and edge %s", async (edge, size) => {
    const original = new File(["image"], "photo.png", { type: "image/png" });
    const close = vi.fn();
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 3000, height: 2250, close })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(width: number, height: number) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect, drawImage: vi.fn() };
        }
        async convertToBlob(options: { type: string; quality: number }) {
          encodes.push(options);
          return new Blob(["jpeg"], { type: options.type });
        }
      },
    );

    try {
      const result = await kinPhotoReencode(original, 0.7, edge);

      expect(canvases).toEqual([size]);
      expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.7 }]);
      expect(fillRect).toHaveBeenCalledWith(0, 0, size.width, size.height);
      expect(result?.name).toBe("photo.jpg");
      expect(result?.lastModified).toBe(original.lastModified);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
