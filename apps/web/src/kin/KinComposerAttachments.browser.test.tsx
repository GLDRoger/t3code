import { KIN_BILLS } from "@t3tools/client-runtime/kin/kinBills";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { ExpandedImageDialogHost } from "../components/chat/ExpandedImageDialog";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  composerFileNeedsReattach,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  KinAttachButton,
  KinComposerAttachmentStrip,
  kinPreviewKey,
  useKinComposerAttachments,
} from "./KinComposerAttachments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { kinAttachmentTarget, kinDraftAtom } from "./kinDraft";
import { KinMessageAttachments } from "./KinMessageAttachments";
import { kinLocalPreviews } from "./kinOutbox";

const uploads = vi.hoisted(() => ({
  started: [] as Array<{ readonly id: string; readonly file: File }>,
  released: [] as Array<string>,
}));

vi.mock(import("../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  startAttachmentUpload: ((input: { readonly image: { id: string; file: File } }) => {
    uploads.started.push({ id: input.image.id, file: input.image.file });
  }) as never,
  releaseAttachmentUpload: (id: string) => {
    uploads.released.push(id);
  },
  awaitAttachmentUploads: async () => {},
  // Every started upload is ready under its own id; a byte-less marker would be sent as one.
  getUploadedAttachments: ((input: {
    readonly images: ReadonlyArray<{
      id: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    }>;
  }) =>
    input.images.map(({ id, name, mimeType, sizeBytes }) => ({
      type: "file",
      id: `uploaded-${id}`,
      name,
      mimeType,
      sizeBytes,
    }))) as never,
}));
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() =>
    new Map([
      [
        "env-1",
        { environment: { capabilities: { fileAttachments: { maxUploadBytes: 1024 * 1024 } } } },
      ],
    ])) as never,
}));
vi.mock(import("./kinClient"), async (importOriginal) => {
  const real = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      send: { ...real.kinClient.send, permissionAtom: () => allowed },
    },
  } as never;
});

const environmentId = EnvironmentId.make("env-1");

function setup(draftKey: string) {
  uploads.started.length = 0;
  uploads.released.length = 0;
  useComposerDraftStore.getState().clearComposerContent(kinAttachmentTarget(draftKey));
}

async function picture(name: string, color: string): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 120;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("no canvas");
  if (color === "noise") {
    // Pixels a PNG can't squeeze, so its data URL is far larger than a plain picture's.
    const pixels = context.createImageData(160, 120);
    let seed = 7;
    for (let index = 0; index < pixels.data.length; index++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      pixels.data[index] = index % 4 === 3 ? 255 : seed & 255;
    }
    context.putImageData(pixels, 0, 0);
  } else {
    context.fillStyle = color;
    context.fillRect(0, 0, 160, 120);
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("no picture");
  return new File([blob], name, { type: "image/png" });
}

function Composer(props: {
  readonly draftKey: string;
  readonly attach: (
    add: (files: File[]) => Promise<boolean>,
    state: ReturnType<typeof useKinComposerAttachments>,
  ) => void;
}) {
  const files = useKinComposerAttachments({ environmentId, draftKey: props.draftKey });
  props.attach(files.add, files);
  return (
    <>
      <KinComposerAttachmentStrip
        environmentId={environmentId}
        draftKey={props.draftKey}
        state={files}
      />
      <ExpandedImageDialogHost threadKey={kinPreviewKey(props.draftKey)} />
    </>
  );
}

describe("a chat opened to add bills", () => {
  it("says to attach with the paperclip, and the line goes once bills are attached", async () => {
    const asked = vi.fn();
    const add = vi.fn((_files: File[]) => Promise.resolve(true));
    await using screen = await render(
      <KinAttachButton
        addComposerAttachments={add}
        focusComposer={() => {}}
        pickOnArrival={{ ask: true, asked, line: KIN_BILLS.attachLine }}
      />,
      { router: false }, // the paperclip has no links
    );
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).toBeVisible();
    expect(asked).toHaveBeenCalledTimes(1);

    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("no file input");
    await userEvent.upload(input, new File(["%PDF"], "bill.pdf", { type: "application/pdf" }));
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).not.toBeInTheDocument();
    expect(add).toHaveBeenCalledTimes(1);
  });
});

describe("a file the draft waits to have attached again", () => {
  it("takes its marker's place in a full draft and starts uploading", async () => {
    const draftKey = "reattach-draft";
    setup(draftKey);
    const target = kinAttachmentTarget(draftKey);
    const markers = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => ({
      type: "file" as const,
      id: `marker-${index}`,
      name: `bill-${index}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: 4,
      file: null,
    }));
    useComposerDraftStore.getState().addFiles(target, markers, { appendReference: false });
    let add: (files: File[]) => Promise<boolean> = async () => false;
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Composer draftKey={draftKey} attach={(next) => (add = next)} />
      </AppAtomRegistryProvider>,
      { router: false }, // the strip renders no links
    );

    const picked = new File(["%PDF"], "bill-7.pdf", { type: "application/pdf" });
    expect(await add([picked])).toBe(true);
    const files = useComposerDraftStore.getState().getComposerDraft(target)?.files ?? [];
    expect(files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(files[7]?.file).toBe(picked);
    expect(uploads.started).toEqual([{ id: files[7]?.id, file: picked }]);
  });
});

describe("drawing on a picture before it goes", () => {
  it("a draft picture offers Draw, and saving swaps its bytes under the same id", async () => {
    const draftKey = "draw-draft";
    setup(draftKey);
    let add: (files: File[]) => Promise<boolean> = async () => false;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Composer draftKey={draftKey} attach={(next) => (add = next)} />
      </AppAtomRegistryProvider>,
      { router: false }, // the strip and viewer render no links
    );
    expect(await add([await picture("van.png", "#3a7")])).toBe(true);
    const draft = () =>
      useComposerDraftStore.getState().getComposerDraft(kinAttachmentTarget(draftKey));
    const original = draft()?.images[0];
    if (original === undefined) throw new Error("no draft picture");

    // The tile's remove button covers its top right.
    await userEvent.click(screen.getByRole("button", { name: "Preview van.png" }), {
      position: { x: 12, y: 52 },
    });
    await userEvent.click(page.getByRole("button", { name: "Draw on image" }));
    const overlay = page.getByRole("img", { name: "Draw on van.png" });
    await expect.element(overlay).toBeVisible();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + x,
        y: frame.top + y,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    const box = overlay.element().getBoundingClientRect();
    await mouse("mousePressed", box.left + 10, box.top + 20);
    await mouse("mouseMoved", box.left + 60, box.top + 40);
    await mouse("mouseReleased", box.left + 60, box.top + 40);
    await vi.waitFor(() =>
      expect(overlay.element().querySelectorAll(":scope > path").length).toBe(1),
    );
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect.element(page.getByRole("button", { name: "Done" })).not.toBeInTheDocument();

    const edited = draft()?.images;
    expect(edited?.map((image) => image.id)).toEqual([original.id]);
    expect(edited?.[0]?.file).not.toBe(original.file);
    expect(uploads.released).toEqual([original.id]);
    expect(uploads.started.at(-1)).toEqual({ id: original.id, file: edited?.[0]?.file });
  });

  it("a sent picture offers no Draw", async () => {
    const clientMessageId = "sent-1";
    const file = await picture("sent.png", "#a37");
    kinLocalPreviews.remember(clientMessageId, [URL.createObjectURL(file)]);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <KinMessageAttachments
          environmentId={environmentId}
          attachments={[
            {
              type: "image",
              id: "a-1",
              name: "sent.png",
              mimeType: "image/png",
              sizeBytes: file.size,
            },
          ]}
          previewKey="kin:sent"
          clientMessageId={clientMessageId}
          unposted
        />
        <ExpandedImageDialogHost threadKey="kin:sent" />
      </AppAtomRegistryProvider>,
      { router: false }, // a message's pictures render no links
    );
    await userEvent.click(screen.getByRole("button", { name: /sent\.png/ }));
    await expect.element(page.getByRole("button", { name: "Close image preview" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Draw on image" }))
      .not.toBeInTheDocument();
    kinLocalPreviews.forget(clientMessageId);
  });
});

describe("a draft with files, read back after a reload", () => {
  const marker = (id: string, name: string) => ({
    id,
    name,
    mimeType: "application/pdf",
    sizeBytes: 4,
  });
  const orbit = marker("file-orbit", "bill-orbit.pdf");
  const lantern = marker("file-lantern", "lantern-quote.pdf");
  const pastedLink = "see [old.pdf](t3-context://v1/file/file_elsewhere)";

  it.each([
    ["one file and nothing typed", "", [orbit]],
    ["two files and nothing typed", "", [orbit, lantern]],
    ["words on two lines", "Rent for March\nand the deposit", [orbit, lantern]],
    ["words ending in a line break", "Rent for March\n", [orbit]],
    ["words with spaces around and inside", "  two  spaces\t", [orbit]],
    ["a link the person pasted", pastedLink, [orbit]],
    [
      "the person's own file linked by hand",
      `look at [bill-orbit.pdf](t3-context://v1/file/file_file-orbit) again`,
      [orbit],
    ],
  ])("with %s shows and sends only what was typed", async (_name, typed, files) => {
    const draftKey = `restored-${files.length}-${typed.length}`;
    setup(draftKey);
    localStorage.setItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: 9,
        state: {
          draftsByThreadKey: {
            [kinAttachmentTarget(draftKey)]: { prompt: typed, attachments: [], files },
          },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      }),
    );
    try {
      await useComposerDraftStore.persist.rehydrate();
      const draft = useComposerDraftStore
        .getState()
        .getComposerDraft(kinAttachmentTarget(draftKey));
      // The "attach again" marks stay: the files are there, without their bytes.
      expect(draft?.files.map((file) => file.name)).toEqual(files.map((file) => file.name));
      expect(appAtomRegistry.get(kinDraftAtom(draftKey))).toBe(typed);
      useComposerDraftStore
        .getState()
        .addFiles(
          kinAttachmentTarget(draftKey),
          [{ ...marker("file-later", "later.pdf"), type: "file", file: null }],
          {
            appendReference: false,
          },
        );
      expect(appAtomRegistry.get(kinDraftAtom(draftKey))).toBe(typed);
    } finally {
      localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
      setup(draftKey);
    }
  });

  type Hook = ReturnType<typeof useKinComposerAttachments>;
  /** The browser's storage, holding at most `room.chars` characters of drafts at a time. */
  const limitDraftStorage = (room: { chars: number }) => {
    const keep = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === COMPOSER_DRAFT_STORAGE_KEY && value.length > room.chars)
        throw new DOMException("full", "QuotaExceededError");
      keep.call(this, key, value);
    });
  };
  const savedDraft = (draftKey: string) => {
    const text = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    const draft = text === null ? undefined : JSON.parse(text).state.draftsByThreadKey[draftKey];
    return {
      prompt: draft?.prompt,
      photos: (draft?.attachments ?? []).map((photo: { name: string }) => photo.name),
      markers: (draft?.files ?? []).map((file: { name: string }) => file.name),
    };
  };

  it("leaves a T3 thread's draft as T3 saves it: a refused photo keeps no marker", async () => {
    const yard = scopeThreadRef(environmentId, ThreadId.make("t3-yard-thread"));
    const alone = scopeThreadRef(environmentId, ThreadId.make("t3-photo-only-thread"));
    const store = useComposerDraftStore.getState();
    const photo = await picture("tidewater-yard.png", "#2a7");
    const image = (id: string) => ({
      type: "image" as const,
      id,
      name: photo.name,
      mimeType: photo.type,
      sizeBytes: photo.size,
      previewUrl: URL.createObjectURL(photo),
      file: photo,
    });
    try {
      store.setPrompt(yard, "yard photos");
      store.addImage(yard, image("t3-unsaved"));
      store.addImage(alone, image("t3-alone"));
      const saved = partializeComposerDraftStoreState(useComposerDraftStore.getState());
      expect(saved.draftsByThreadKey[scopedThreadKey(yard)]).toEqual({
        prompt: "yard photos",
        attachments: [],
      });
      expect(saved.draftsByThreadKey[scopedThreadKey(alone)]).toBeUndefined();
    } finally {
      store.clearComposerContent(yard);
      store.clearComposerContent(alone);
    }
  });

  it("with a photo the browser had no room to keep, Send waits until its row is removed, even after it is picked again", async () => {
    const draftKey = "restored-photo";
    setup(draftKey);
    const target = kinAttachmentTarget(draftKey);
    const room = { chars: 20_000 };
    using _storage = limitDraftStorage(room);
    let hook: Hook | undefined;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Composer draftKey={draftKey} attach={(_add, state) => (hook = state)} />
      </AppAtomRegistryProvider>,
      { router: false }, // the strip renders no links
    );
    try {
      useComposerDraftStore.getState().setPrompt(target, "Tidewater yard photos from today");
      const photo = await picture("tidewater-yard.png", "noise");
      expect(await hook?.add([photo])).toBe(true);
      await expect
        .element(page.getByLabelText("Draft attachment may not persist"))
        .toBeInTheDocument();
      await vi.waitFor(() =>
        expect(savedDraft(target)).toEqual({
          prompt: "Tidewater yard photos from today",
          photos: [],
          markers: ["tidewater-yard.png"],
        }),
      );

      await useComposerDraftStore.persist.rehydrate();
      expect(appAtomRegistry.get(kinDraftAtom(draftKey))).toBe("Tidewater yard photos from today");
      await vi.waitFor(() =>
        expect(hook?.files.map((file) => [file.name, composerFileNeedsReattach(file)])).toEqual([
          ["tidewater-yard.png", true],
        ]),
      );
      expect(hook?.images).toEqual([]);
      const blocked =
        "Remove the rows marked “Remove to send”. Those photos were not kept, so add them again if you need them.";
      expect(hook?.blockReason).toBe(blocked);
      // Picking it again never clears this row, so the row asks only to be removed.
      await expect.element(screen.getByText("Remove to send")).toBeVisible();
      await expect.element(screen.getByText("Attach again")).not.toBeInTheDocument();

      uploads.started.length = 0;
      expect(await hook?.add([photo])).toBe(true);
      await vi.waitFor(() =>
        expect(hook?.images.map((image) => image.name)).toEqual(["tidewater-yard.png"]),
      );
      expect(hook?.files.map((file) => file.name)).toEqual(["tidewater-yard.png"]);
      expect(hook?.blockReason).toBe(blocked);

      // The new tile's × has the same name; this one sits in the row that says to remove it.
      const row = screen.getByText("Remove to send").element().parentElement;
      const removeRow = row?.querySelector('button[aria-label="Remove tidewater-yard.png"]');
      if (!(removeRow instanceof HTMLElement)) throw new Error("no remove on the row");
      await userEvent.click(removeRow);
      await vi.waitFor(() => expect(hook?.blockReason).toBeNull());
      expect(hook?.files).toEqual([]);
      const images = hook?.images ?? [];
      expect(uploads.started.map((upload) => upload.id)).toEqual(images.map((image) => image.id));
      const sent = await hook?.settle();
      expect(sent?._tag === "ready" ? [sent.images, sent.attachments.length] : sent).toEqual([
        [images[0]?.file],
        1,
      ]);
      expect(appAtomRegistry.get(kinDraftAtom(draftKey))).toBe("Tidewater yard photos from today");
    } finally {
      await useComposerDraftStore.persist.clearStorage();
      setup(draftKey);
    }
  });

  it("a photo with a file's name never clears that file's row", async () => {
    const draftKey = "restored-tiff";
    setup(draftKey);
    const target = kinAttachmentTarget(draftKey);
    const tiff = {
      type: "file" as const,
      id: "file-same-tiff",
      name: "same.tiff",
      mimeType: "image/tiff",
      sizeBytes: 4,
      file: null,
    };
    useComposerDraftStore.getState().addFiles(target, [tiff], { appendReference: false });
    let hook: Hook | undefined;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Composer draftKey={draftKey} attach={(_add, state) => (hook = state)} />
      </AppAtomRegistryProvider>,
      { router: false }, // the strip renders no links
    );
    try {
      // A TIFF goes as a file, so picking that file again does replace its row.
      await expect.element(screen.getByText("Attach again")).toBeVisible();
      expect(await hook?.add([await picture("same.tiff", "#a72")])).toBe(true);
      await vi.waitFor(() =>
        expect(hook?.images.map((image) => image.name)).toEqual(["same.tiff"]),
      );
      expect(hook?.files.map((file) => file.id)).toEqual([tiff.id]);
      expect(hook?.blockReason).toBe("Attach the marked files again, or remove them to send.");
    } finally {
      setup(draftKey);
    }
  });

  it.each([
    ["room for the marker", 1_000, { photos: ["dock.png"], markers: ["tidewater-yard.png"] }],
    ["no room left", 0, { photos: [], markers: ["dock.png", "tidewater-yard.png"] }],
  ])(
    "with %s, a photo saved before stays known when a later one is refused",
    async (_name, headroom, expected) => {
      const draftKey = `restored-mixed-${headroom}`;
      setup(draftKey);
      const target = kinAttachmentTarget(draftKey);
      const room = { chars: Infinity };
      using _storage = limitDraftStorage(room);
      let hook: Hook | undefined;
      await using _screen = await render(
        <AppAtomRegistryProvider>
          <Composer draftKey={draftKey} attach={(_add, state) => (hook = state)} />
        </AppAtomRegistryProvider>,
        { router: false }, // the strip renders no links
      );
      try {
        useComposerDraftStore.getState().setPrompt(target, "Dock and yard");
        expect(await hook?.add([await picture("dock.png", "#27a")])).toBe(true);
        await vi.waitFor(() => expect(savedDraft(target).photos).toEqual(["dock.png"]));
        room.chars = (localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)?.length ?? 0) + headroom;

        expect(await hook?.add([await picture("tidewater-yard.png", "noise")])).toBe(true);
        await vi.waitFor(() =>
          expect(savedDraft(target)).toEqual({ prompt: "Dock and yard", ...expected }),
        );
      } finally {
        await useComposerDraftStore.persist.clearStorage();
        setup(draftKey);
      }
    },
  );
});
