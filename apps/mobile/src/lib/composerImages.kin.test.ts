import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const files = new Map<
  string,
  { base64: string; deleted: boolean; text?: string; mimeType?: string }
>();

const manipulator = vi.hoisted(() => {
  const state = {
    sourceSize: { width: 0, height: 0 },
    renderedBase64: "cmVuZGVyZWQ=",
    resized: [] as Array<{ width: number; height: number }>,
  };
  const manipulate = vi.fn((source: string | { width: number; height: number }) => {
    let size = typeof source === "string" ? state.sourceSize : source;
    const context = {
      resize: vi.fn((next: { width: number; height: number }) => {
        state.resized.push(next);
        size = next;
        return context;
      }),
      renderAsync: vi.fn(async () => ({
        ...size,
        release: vi.fn(),
        saveAsync: vi.fn(async (options: { format: string }) => {
          const uri = `file:///cache/rendered.${options.format}`;
          files.set(uri, { base64: state.renderedBase64, deleted: false });
          return { uri, base64: state.renderedBase64 };
        }),
      })),
    };
    return context;
  });
  return { state, manipulate };
});
import { KIN_CHAT_PHOTO_MAX_EDGE } from "@t3tools/client-runtime/kin/kinPhotoFit";
import { convertPastedImagesToAttachments } from "./composerImages";

/** A JPEG's start, enough for its size to be read: SOI, then a baseline frame header. */
function jpegStart(width: number, height: number): string {
  const jpeg = Buffer.alloc(2048);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(jpeg);
  jpeg.writeUInt16BE(height, 7);
  jpeg.writeUInt16BE(width, 9);
  return jpeg.toString("base64");
}

vi.mock("expo-image-manipulator", () => ({
  ImageManipulator: { manipulate: manipulator.manipulate },
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;
    readonly name: string;
    readonly parentDirectory: { readonly uri: string };

    constructor(parent: string | { readonly uri: string }, name?: string) {
      const parentUri = typeof parent === "string" ? parent : parent.uri;
      this.uri = name ? `${parentUri}/${name}` : parentUri;
      this.name = name ?? this.uri.split("/").at(-1) ?? "file";
      this.parentDirectory = { uri: this.uri.slice(0, -(this.name.length + 1)) };
    }

    get exists(): boolean {
      return files.has(this.uri) && files.get(this.uri)?.deleted === false;
    }

    get type(): string {
      return files.get(this.uri)?.mimeType ?? "";
    }

    get size(): number | null {
      const entry = files.get(this.uri);
      return entry && !entry.deleted
        ? Math.floor((entry.base64.replace(/=+$/, "").length * 3) / 4)
        : null;
    }

    async copy(destination: { readonly uri: string }): Promise<void> {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing file");
      files.set(destination.uri, { ...entry });
    }

    async base64(): Promise<string> {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return entry.base64;
    }

    delete(): void {
      const entry = files.get(this.uri);
      if (entry) {
        entry.deleted = true;
      }
    }

    create(): void {
      files.set(this.uri, { base64: "", deleted: false });
    }

    write(text: string): void {
      files.set(this.uri, { base64: "", deleted: false, text });
    }

    moveSync(destination: { readonly uri: string }): void {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing staged file");
      files.set(destination.uri, entry);
      files.delete(this.uri);
    }
  },
  Directory: class {
    readonly uri: string;

    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }

    create(): void {}
  },
  FileMode: { ReadOnly: "r", WriteOnly: "w" },
  Paths: { document: "file:///documents" },
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, data: string) => `sha256:${data}`,
}));

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
    manipulator.state.renderedBase64 = "cmVuZGVyZWQ=";
    manipulator.state.resized = [];
  });

  it.each([
    ["a thread's 2000 px", "image/heic", 4032, undefined, [{ width: 2000, height: 1500 }]],
    [
      "a Kin chat's 3200 px",
      "image/heic",
      4032,
      KIN_CHAT_PHOTO_MAX_EDGE,
      [{ width: 3200, height: 2400 }],
    ],
    ["a Kin chat's 3200 px", "image/heic", 3000, KIN_CHAT_PHOTO_MAX_EDGE, []],
    ["a thread's 2000 px", "image/jpeg", 4032, undefined, [{ width: 2000, height: 1500 }]],
    [
      "a Kin chat's 3200 px",
      "image/jpeg",
      4032,
      KIN_CHAT_PHOTO_MAX_EDGE,
      [{ width: 3200, height: 2400 }],
    ],
  ] as const)(
    "fits a pasted photo to %s (%s, %i px wide)",
    async (_, mimeType, width, maxEdge, resized) => {
      const uri = "content://media/external/images/media/44";
      const height = (width * 3) / 4;
      files.set(uri, { base64: jpegStart(width, height), deleted: false, mimeType });
      manipulator.state.sourceSize = { width, height };

      const { attachments } = await convertPastedImagesToAttachments({
        uris: [uri],
        existingCount: 0,
        ...(maxEdge === undefined ? {} : { maxEdge }),
      });

      expect(attachments).toHaveLength(1);
      expect(manipulator.state.resized).toEqual(resized);
    },
  );

  it("keeps a pasted JPEG's own bytes in a Kin chat when it is within 3,200 px", async () => {
    const uri = "content://media/external/images/media/45";
    const original = jpegStart(3000, 2250);
    files.set(uri, { base64: original, deleted: false, mimeType: "image/jpeg" });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
      maxEdge: KIN_CHAT_PHOTO_MAX_EDGE,
    });

    expect(attachments).toEqual([expect.objectContaining({ mimeType: "image/jpeg" })]);
    expect(files.get(attachments[0]!.fileUri!)?.base64).toBe(original);
    expect(manipulator.manipulate).not.toHaveBeenCalledWith(uri);
  });
});
