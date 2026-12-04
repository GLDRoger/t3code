import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createComposerImageThumbnail, prepareImageForAttachment } from "./imageCompression";
import { KIN_CHAT_PHOTO_MAX_EDGE } from "@t3tools/client-runtime/kin/kinPhotoFit";

const mocks = vi.hoisted(() => ({
  heicTo: vi.fn(),
}));

const originalCreateImageBitmap = globalThis.createImageBitmap;

const originalOffscreenCanvas = globalThis.OffscreenCanvas;

function makeHeicFile(options?: {
  name?: string;
  type?: string;
  width?: number;
  height?: number;
  lastModified?: number;
  paddingBytes?: number;
}): File {
  const encoder = new TextEncoder();
  const makeBox = (name: string, ...contents: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + contents.reduce((size, content) => size + content.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(encoder.encode(name), 4);
    let offset = 8;
    for (const content of contents) {
      bytes.set(content, offset);
      offset += content.length;
    }
    return bytes;
  };

  const dimensions = new Uint8Array(12);
  const view = new DataView(dimensions.buffer);
  view.setUint32(4, options?.width ?? 4000);
  view.setUint32(8, options?.height ?? 3000);
  const properties = makeBox("iprp", makeBox("ipco", makeBox("ispe", dimensions)));

  return new File(
    [
      makeBox("ftyp", encoder.encode("heic"), new Uint8Array(4)),
      ...(options?.paddingBytes ? [makeBox("free", new Uint8Array(options.paddingBytes))] : []),
      makeBox("meta", new Uint8Array(4), properties),
    ],
    options?.name ?? "photo.heic",
    {
      type: options?.type ?? "image/heic",
      ...(options?.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    },
  );
}

function stubCanvasPipeline(
  sizeForQuality: (quality: number) => number,
  options?: { supportsWebp?: boolean; htmlCanvas?: boolean },
) {
  const supportsWebp = options?.supportsWebp ?? true;
  const close = vi.fn();
  const fillRect = vi.fn();
  const canvasSizes: Array<{ width: number; height: number }> = [];
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 4000, height: 3000, close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {
        canvasSizes.push({ width, height });
      }
      getContext() {
        return {
          fillStyle: "",
          fillRect,
          drawImage: vi.fn(),
        };
      }
      async convertToBlob({ type, quality }: { type: string; quality: number }) {
        const resolvedType = type === "image/webp" && !supportsWebp ? "image/png" : type;
        return new Blob([new Uint8Array(sizeForQuality(quality))], { type: resolvedType });
      }
    },
  );
  if (options?.htmlCanvas) {
    const Canvas = globalThis.OffscreenCanvas;
    class HtmlCanvas extends Canvas {
      toBlob(callback: BlobCallback, type: string, quality: number) {
        void this.convertToBlob({ type, quality }).then(callback);
      }
    }
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("HTMLCanvasElement", HtmlCanvas);
    vi.stubGlobal("document", { createElement: () => new HtmlCanvas(0, 0) });
  }
  return { close, fillRect, canvasSizes };
}

vi.mock("heic-to/csp", () => ({
  heicTo: mocks.heicTo,
}));

beforeEach(() => {
  vi.stubGlobal(
    "FileReader",
    class extends EventTarget {
      result: string | null = null;
      error: unknown = null;
      async readAsDataURL(blob: Blob) {
        try {
          const bytes = await blob.arrayBuffer();
          this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
          this.dispatchEvent(new Event("load"));
        } catch (error) {
          this.error = error;
          this.dispatchEvent(new Event("error"));
        }
      }
    },
  );
});

afterEach(() => {
  mocks.heicTo.mockReset();
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("HEIC attachment preparation", () => {
  it.each([["a Kin chat", KIN_CHAT_PHOTO_MAX_EDGE]])(
    "shares the native decode with its thumbnail in %s, before JPEG encoding finishes",
    async (_, edge) => {
      const { close } = stubCanvasPipeline(() => 3);
      let finishEncoding!: (blob: Blob) => void;
      const jpeg = new Promise<Blob>((resolve) => {
        finishEncoding = resolve;
      });
      const Canvas = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        "OffscreenCanvas",
        class extends Canvas {
          override convertToBlob(options?: ImageEncodeOptions) {
            return options?.type === "image/jpeg" ? jpeg : super.convertToBlob(options);
          }
        },
      );
      const original = makeHeicFile();
      const preparation = prepareImageForAttachment(original, 1024, edge);
      const queued = prepareImageForAttachment(makeHeicFile({ name: "next.heic" }), 1024, edge);
      const results = Promise.all([preparation, queued]);
      try {
        const thumbnail = await createComposerImageThumbnail(original);
        expect(thumbnail).toMatch(/^data:image\/png;base64,/);
        expect(mocks.heicTo).not.toHaveBeenCalled();
        expect(createImageBitmap).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
      } finally {
        finishEncoding(new Blob([new Uint8Array(4)], { type: "image/jpeg" }));
        await results;
      }
      const [result, next] = await results;
      expect(result.ok && result.file.type).toBe("image/jpeg");
      expect(result.ok && result.file.size).toBe(4);
      expect(next.ok).toBe(true);
      expect(close).toHaveBeenCalledTimes(2);
    },
  );

  it.each([["a Kin chat's 3200px", KIN_CHAT_PHOTO_MAX_EDGE, { width: 3200, height: 2400 }]])(
    "resizes decoded HEIC pixels to %s before encoding the JPEG",
    async (_, edge, size) => {
      const original = makeHeicFile({
        name: "large.heic",
        type: "image/heic",
      });
      const { close, canvasSizes } = stubCanvasPipeline(() => 200_000);
      vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
      mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

      const result = await prepareImageForAttachment(original, 1_000_000, edge);

      expect(result.ok && result.file.name).toBe("large.jpg");
      expect(result.ok && result.file.type).toBe("image/jpeg");
      expect(result.ok && result.file.size).toBeLessThanOrEqual(1_000_000);
      expect(close).toHaveBeenCalledTimes(1);
      expect(createImageBitmap).toHaveBeenCalledTimes(1);
      expect(canvasSizes).toEqual([size, { width: 256, height: 256 }]);
    },
  );
});

describe("attachment max edge", () => {
  const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];

  const jpegHeader = (width: number, height: number) => [
    0xff,
    0xd8,
    0xff,
    0xc0,
    ...u16(17),
    8,
    ...u16(height),
    ...u16(width),
  ];
  const image = (header: number[], name: string, type: string) =>
    new File([new Uint8Array([...header, ...new Uint8Array(2048).fill(7)])], name, { type });

  function stubDecoder(bitmapSize: { width: number; height: number }) {
    const decode = vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }));
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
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
          return new Blob([new Uint8Array(500_000)], { type: options.type });
        }
      },
    );
    return { decode, canvases, encodes, fillRect };
  }

  it.each([["a Kin chat's 3200px", KIN_CHAT_PHOTO_MAX_EDGE, { width: 2400, height: 3200 }]])(
    "scales a rotated JPEG by its displayed size to %s and keeps it a JPEG",
    async (_, edge, size) => {
      const { canvases, encodes } = stubDecoder({ width: 3024, height: 4032 });
      const original = image(jpegHeader(4032, 3024), "photo.jpg", "image/jpeg");

      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, edge);

      expect(canvases).toEqual([size]);
      expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
      expect(result.ok && result.file.type).toBe("image/jpeg");
      expect(result.ok && result.imageSize).toEqual(size);
    },
  );

  it.each([
    {
      label: "a 3000px JPEG in a Kin chat",
      header: jpegHeader(3000, 2250),
      type: "image/jpeg",
      edge: KIN_CHAT_PHOTO_MAX_EDGE,
    },
  ])("passes $label through without decoding it", async ({ header, type, edge }) => {
    const { decode } = stubDecoder({ width: 3000, height: 1040 });
    const original = image(header, "image", type);

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024, edge);

    expect(result.ok && result.file).toBe(original);
    expect(result.ok && result.recompressed).toBe(false);
    expect(decode).not.toHaveBeenCalled();
  });
});
