import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  isProviderSendTurnSupportedImageMimeType,
  type EnvironmentId,
  type KinAttachment,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";

import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "../components/chat/ComposerAttachmentStrip";
import {
  classifyComposerAttachmentFile,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
} from "../components/chat/composerAttachmentFiles";
import { serializeComposerImages } from "../components/chat/composerImagePersistence";
import { useComposerAttachmentIntake } from "../components/chat/useComposerAttachmentIntake";
import { openExpandedImagePreview } from "../components/chat/ExpandedImageDialog";
import type { EditedImage } from "../components/chat/ImageAnnotationOverlay";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
  usePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerFileNeedsReattach,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../composerDraftStore";
import { useTheme } from "../hooks/useTheme";
import { KIN_PREPARING_IMAGES } from "./KinComposerNotice";
import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  releaseAttachmentUpload,
  releaseDraftAttachment,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../lib/attachmentUploadQueue";
import {
  inheritComposerImageThumbnail,
  isHeicImageFile,
  prepareImageForAttachment,
} from "../lib/imageCompression";
import { kinPhotoReencode } from "./kinPhotoReencode";
import { KIN_PHOTO_FIT, kinPhotosFit } from "@t3tools/client-runtime/kin/kinPhotoFit";
import { randomUUID } from "../lib/utils";
import { useServerConfigs } from "../state/entities";
import { kinClient } from "./kinClient";
import { kinAttachmentTarget } from "./kinDraft";

/** Where a Kin chat's image previews open; mount `ExpandedImageDialogHost` with the same key. */
export const kinPreviewKey = (draftKey: string) => `kin:${draftKey}`;

type DraftAttachment = ComposerImageAttachment | ComposerFileAttachment;

export type KinDraftAttachments =
  | {
      readonly _tag: "ready";
      readonly attachments: ReadonlyArray<KinAttachment>;
      /** The images' own bytes, in order, which show until the posted message's copies load. */
      readonly images: ReadonlyArray<Blob>;
    }
  | { readonly _tag: "blocked"; readonly reason: string };

/**
 * The files waiting in one Kin chat's composer, held and uploaded the way a thread's are. A
 * message carries only what the upload returned: an id, a name, a type and a size.
 */
export function useKinComposerAttachments(input: {
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  /** A chat's photos keep more pixels (`KIN_CHAT_PHOTO_MAX_EDGE`); unset keeps a thread's edge. */
  readonly photoMaxEdge?: number;
}) {
  const { environmentId, draftKey, photoMaxEdge } = input;
  const target = kinAttachmentTarget(draftKey);
  const draft = useComposerThreadDraft(target);
  const preparing = usePreparingComposerImages(target);
  // Whoever may post in a Kin chat may attach: the upload stays theirs alone until a send the
  // host checks against the chat claims it.
  const canPost = useAtomValue(kinClient.send.permissionAtom(environmentId));
  const config = useServerConfigs().get(environmentId) ?? null;
  const maxFileBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null;
  const capability = {
    attachmentUploadsCapabilityKnown: config !== null,
    supportsAttachmentUploads: config !== null,
    maxFileAttachmentBytes: maxFileBytes,
  };
  const stagingLimit = fileAttachmentStagingLimit(capability);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const [error, setError] = useState<string | null>(null);

  const attachments: ReadonlyArray<DraftAttachment> = [...draft.images, ...draft.files];
  const count = attachments.length + preparing.length;
  const marked = draft.files.filter(composerFileNeedsReattach);
  // A lost photo's row cannot be filled again, so its sentence asks only for the row to go.
  const reattachReason =
    marked.length === 0
      ? null
      : marked.every(isLostPhoto)
        ? KIN_LOST_PHOTOS_BLOCK
        : "Attach the marked files again, or remove them to send.";
  const failed = attachments.find((attachment) => uploads[attachment.id]?.status === "failed");
  const blockReason =
    fileAttachmentCapabilityBlockReason({ ...capability, files: draft.files }) ??
    reattachReason ??
    (failed === undefined ? null : `'${failed.name}' did not upload. Retry it or remove it.`);

  const store = () => useComposerDraftStore.getState();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the draft's images as data URLs into the draft store's persisted copy, as the thread composer does, so a reload keeps them
  useEffect(() => {
    let cancelled = false;
    const images = draft.images;
    void (async () => {
      const drafts = useComposerDraftStore.getState();
      if (images.length === 0) {
        drafts.clearPersistedAttachments(target);
        return;
      }
      keepUnsavedImageMarkers(target);
      const serialized = await serializeComposerImages(
        images,
        drafts.getComposerDraft(target)?.persistedAttachments ?? [],
      );
      if (cancelled) return;
      await drafts.syncPersistedAttachments(target, serialized);
      // Storage refused a photo: save again at once, so a marker is kept while the page is open.
      const after = drafts.getComposerDraft(target);
      if (!cancelled && after !== null && after.nonPersistedImageIds.length > 0)
        await drafts.syncPersistedAttachments(target, after.persistedAttachments);
    })();
    return () => {
      cancelled = true;
    };
  }, [draft.images, target]);

  const draftNow = () => store().getComposerDraft(target);
  const startUploads = (attachments: ReadonlyArray<DraftAttachment>) => {
    for (const image of attachments)
      startAttachmentUpload({ environmentId, image, draftTarget: target });
  };

  /** What the box's other images already take of the message's image cap. */
  const heldImageBytes = (except: ReadonlySet<string>) =>
    [...(draftNow()?.images ?? []), ...(draftNow()?.files ?? [])]
      .filter(
        (one) =>
          !except.has(one.id) &&
          // A photo to attach again has no bytes to send.
          !(one.type === "file" && composerFileNeedsReattach(one)) &&
          (one.type === "image" || isProviderSendTurnSupportedImageMimeType(one.mimeType)),
      )
      .reduce((sum, one) => sum + one.sizeBytes, 0);

  /**
   * New photos with those already in the box, under the message's image cap: re-encoded when
   * together they would pass it (`kinPhotosFit`), or null when even that can't fit them.
   */
  const fitPhotos = async (
    images: ReadonlyArray<ComposerImageAttachment>,
  ): Promise<ReadonlyArray<ComposerImageAttachment> | null> => {
    const fitted = await kinPhotosFit({
      items: images.map((image) => ({
        source: image,
        bytes: image.sizeBytes,
        longEdge: null,
        reencode: image.mimeType !== "image/gif",
      })),
      cap: KIN_PHOTO_FIT.cap - heldImageBytes(new Set(images.map((image) => image.id))),
      encode: async (image, step) => {
        const file = await kinPhotoReencode(image.file, step.quality, step.maxEdge);
        if (file === null) return null;
        inheritComposerImageThumbnail(image.file, file);
        const photo: ComposerImageAttachment = {
          ...image,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: URL.createObjectURL(file),
          file,
        };
        return { photo, bytes: file.size };
      },
    });
    return fitted._tag === "fits" ? fitted.items : null;
  };

  const storeImages = (images: ReadonlyArray<ComposerImageAttachment>): string[] => {
    const stored = store().addImages(target, [...images]);
    startUploads(images.filter((image) => stored.includes(image.id)));
    return stored;
  };

  /**
   * Photos that together pass the message's image cap keep their places as new tiles while
   * `fitPhotos` shrinks them; the shared intake lets go of its own tiles when this returns.
   */
  const addImages = (images: ReadonlyArray<ComposerImageAttachment>): string[] => {
    const bytes = images.reduce((sum, image) => sum + image.sizeBytes, 0);
    if (bytes <= KIN_PHOTO_FIT.cap - heldImageBytes(new Set())) return storeImages(images);
    const waiting = images.map((image) => ({
      ...image,
      id: randomUUID(),
      previewUrl: URL.createObjectURL(image.file),
    }));
    addPreparingComposerImages(
      target,
      waiting.map(({ id, name, file }) => ({ id, name, file, hidden: false })),
    );
    void fitPhotos(waiting)
      // A photo that can't be read or encoded is refused like a batch that can't fit.
      .catch(() => null)
      .then((fitted) => {
        // A tile removed meanwhile stays removed.
        const kept = removePreparingComposerImages(target, new Set(waiting.map(({ id }) => id)));
        if (fitted === null) setError(KIN_PHOTO_FIT.tooLarge);
        const stored = new Set(storeImages((fitted ?? []).filter(({ id }) => kept.has(id))));
        const shown = new Set(
          (fitted ?? []).flatMap((image) => (stored.has(image.id) ? [image.previewUrl] : [])),
        );
        for (const image of [...waiting, ...(fitted ?? [])])
          if (!shown.has(image.previewUrl)) URL.revokeObjectURL(image.previewUrl);
      });
    return [];
  };

  const removeImage = (imageId: string) => {
    if (removePreparingComposerImages(target, new Set([imageId])).size > 0) return;
    releaseAttachmentUpload(imageId);
    store().removeImage(target, imageId);
  };

  const intake = useComposerAttachmentIntake({
    // A Kin chat has no thread; this id only routes the intake's refusals to `setThreadError`.
    activeThreadId: ThreadId.make(target),
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: NONE,
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    fileStagingLimit: stagingLimit,
    ...(photoMaxEdge === undefined ? {} : { imageMaxEdge: photoMaxEdge }),
    promptRef: NO_PROMPT,
    // Read at use: the intake looks again after it has awaited a file.
    composerImagesRef: readAtUse(() => [...(draftNow()?.images ?? [])]),
    composerFilesRef: readAtUse(() => [...(draftNow()?.files ?? [])]),
    composerEditorRef: NO_EDITOR,
    isRevertingCheckpointRef: NOT_REVERTING,
    setThreadError: (_thread, message) => setError(message),
    countReservedAttachments: () =>
      (draftNow()?.images.length ?? 0) +
      (draftNow()?.files.length ?? 0) +
      countPreparingComposerImages(target),
    addComposerImage: (image) => addImages([image]),
    addComposerImagesToDraft: addImages,
    addComposerFilesToDraft: (files) => {
      const result = store().addFiles(target, files, { appendReference: false });
      startUploads(files.filter((file) => result.committedIds.includes(file.id)));
      return result;
    },
    removeComposerImageFromDraft: removeImage,
    insertAttachmentReferences: () => false,
  });

  const add = async (picked: ReadonlyArray<File>): Promise<boolean> => {
    if (!canPost) return false;
    const files = picked.map((file) =>
      classifyComposerAttachmentFile(file) === "image"
        ? normalizeComposerImageFileMimeType(file)
        : file,
    );
    // A HEIC tile's thumbnail starts its one conversion, so this edge must ask first.
    for (const file of files)
      if (isHeicImageFile(file))
        void prepareImageForAttachment(
          file,
          PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
          photoMaxEdge,
        ).catch(() => undefined);
    return (await intake.stageComposerAttachments(files)).staged > 0;
  };

  /** T3's drawing tool saved: the flattened picture takes the draft picture's place and id. */
  const saveImageEdit = async (imageId: string, file: File): Promise<EditedImage | null> => {
    const previous = store()
      .getComposerDraft(target)
      ?.images.find((image) => image.id === imageId);
    if (!canPost || previous === undefined) return null;
    const prepared = await prepareImageForAttachment(
      file,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
      photoMaxEdge,
    ).catch(() => null);
    if (!prepared?.ok) return null;
    await readComposerImageBytes(prepared.file);
    const fitted = await fitPhotos([
      {
        ...previous,
        name: prepared.file.name,
        mimeType: prepared.file.type,
        sizeBytes: prepared.file.size,
        file: prepared.file,
      },
    ]);
    const fit = fitted?.[0];
    if (fit === undefined) return null;
    // A re-encode made its own preview; the draft store makes the one it keeps.
    if (fit.previewUrl !== previous.previewUrl) URL.revokeObjectURL(fit.previewUrl);
    const edited = fit.file;
    // The edited bytes replace the old ones under the same id, so its finished upload is stale.
    releaseAttachmentUpload(imageId);
    if (!store().replaceImageFile(target, imageId, edited)) return null;
    const stored = store()
      .getComposerDraft(target)
      ?.images.find((image) => image.id === imageId);
    if (stored === undefined) return null;
    startAttachmentUpload({ environmentId, image: stored, draftTarget: target });
    return { src: stored.previewUrl, file: stored.file };
  };

  const removeFile = (fileId: string) => {
    const file = store()
      .getComposerDraft(target)
      ?.files.find((candidate) => candidate.id === fileId);
    if (file) releaseDraftAttachment(file);
    else releaseAttachmentUpload(fileId);
    store().removeFile(target, fileId);
  };

  /**
   * Waits for the uploads and returns what the message carries. The draft keeps its files until
   * `clear`, so a send that fails here leaves the composer as it was.
   */
  const settle = async (): Promise<KinDraftAttachments> => {
    const current = store().getComposerDraft(target);
    const waiting: ReadonlyArray<DraftAttachment> = [
      ...(current?.images ?? []),
      ...(current?.files ?? []),
    ];
    if (waiting.length === 0) return { _tag: "ready", attachments: [], images: [] };
    for (const attachment of waiting) {
      const upload =
        readAttachmentUpload(attachment.id)?.status === "failed"
          ? retryAttachmentUpload
          : startAttachmentUpload;
      upload({ environmentId, image: attachment, draftTarget: target });
    }
    await awaitAttachmentUploads(waiting.map((attachment) => attachment.id));
    const uploaded = getUploadedAttachments({ environmentId, images: waiting });
    if (uploaded === null)
      return { _tag: "blocked", reason: "An attachment did not upload. Retry it or remove it." };
    return {
      _tag: "ready",
      images: waiting.flatMap((attachment, index) =>
        attachment.type === "image" && uploaded[index] !== undefined ? [attachment.file] : [],
      ),
      // The queue answers in the order asked; a Kin message keeps the kind, not the source.
      attachments: waiting.flatMap((attachment, index) => {
        const stored = uploaded[index];
        return stored === undefined
          ? []
          : [
              {
                type: attachment.type,
                id: stored.id,
                name: stored.name,
                mimeType: stored.mimeType,
                sizeBytes: stored.sizeBytes,
              },
            ];
      }),
    };
  };

  /** Empties the draft once its message is queued. The uploads stay: the message owns them now. */
  const clear = () => {
    setError(null);
    store().clearComposerContent(target);
  };

  return {
    target,
    images: draft.images,
    files: draft.files,
    nonPersistedImageIds: draft.nonPersistedImageIds,
    preparing,
    count,
    /** Why the last pick was turned away; the rest of the draft can still go. */
    refusal: error,
    /** Why the draft cannot go as it stands. */
    blockReason: blockReason ?? (preparing.length > 0 ? KIN_PREPARING_IMAGES : null),
    canAttach: canPost && config !== null,
    maxFileBytes,
    stagingLimit,
    add,
    removeImage,
    saveImageEdit,
    removeFile,
    settle,
    clear,
  };
}

export type KinComposerAttachmentState = ReturnType<typeof useKinComposerAttachments>;

/** The thread composer's strip over a Kin chat's waiting files: tiles, upload state, remove. */
export function KinComposerAttachmentStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly draftKey: string;
  readonly state: KinComposerAttachmentState;
}) {
  const { environmentId, state } = props;
  const { resolvedTheme } = useTheme();
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const previewFile = state.files.find((file) => file.id === previewFileId);
  // Picking a photo again adds a new tile and leaves its row, so that row only offers removal.
  const lostPhotos = state.files.filter(isLostPhoto);
  const files = state.files.filter((file) => !isLostPhoto(file));

  if (state.count === 0) return null;
  return (
    <div className="px-3 pt-3">
      {state.images.length + state.preparing.length > 0 ? (
        <ComposerAttachmentMediaRow
          images={state.images}
          expandedImages={state.images}
          preparingImages={state.preparing}
          videos={NONE}
          pendingSnapShotAnimations={NONE}
          pendingSnapShotIds={NONE}
          uncommittedSnapShotIds={NONE}
          nonPersistedImageIds={state.nonPersistedImageIds}
          snapShotAnimations={false}
          supportsAttachmentUploads
          maxFileAttachmentBytes={state.maxFileBytes}
          environmentId={environmentId}
          attachmentDraftTarget={state.target}
          canOperateThread={state.canAttach}
          onExpandImage={(preview) =>
            openExpandedImagePreview(kinPreviewKey(props.draftKey), preview)
          }
          onFileOpen={noop}
          // Only SnapShot captures offer a copy, and a Kin chat takes none.
          onCopySnapshot={noCopy}
          onSaveImageEdit={state.saveImageEdit}
          onRemoveImage={state.removeImage}
          onRemoveFile={state.removeFile}
        />
      ) : null}
      {lostPhotos.length > 0 ? (
        <ComposerAttachmentFileList
          files={lostPhotos}
          resolvedTheme={resolvedTheme}
          supportsAttachmentUploads
          maxFileAttachmentBytes={state.maxFileBytes}
          // No staging limit: the row reads "Remove to send" instead of "Attach again".
          fileStagingLimit={null}
          environmentId={environmentId}
          attachmentDraftTarget={state.target}
          canOperateThread={state.canAttach}
          onPreviewFile={setPreviewFileId}
          onRemoveFile={state.removeFile}
          removeLabel={lostPhotoRemoveLabel}
        />
      ) : null}
      {files.length > 0 ? (
        <ComposerAttachmentFileList
          files={files}
          resolvedTheme={resolvedTheme}
          supportsAttachmentUploads
          maxFileAttachmentBytes={state.maxFileBytes}
          fileStagingLimit={state.stagingLimit}
          environmentId={environmentId}
          attachmentDraftTarget={state.target}
          canOperateThread={state.canAttach}
          onPreviewFile={setPreviewFileId}
          onRemoveFile={state.removeFile}
        />
      ) : null}
      {previewFile === undefined ? null : (
        <ComposerFilePreviewDialog
          file={previewFile}
          onRemove={state.removeFile}
          onPreviewFileIdChange={setPreviewFileId}
        />
      )}
    </div>
  );
}

const KIN_LOST_PHOTOS_BLOCK =
  "Remove the rows marked “Remove to send”. Those photos were not kept, so add them again if you need them.";

// The re-picked tile's × is already "Remove <name>"; this one removes the copy that wasn't kept.
const lostPhotoRemoveLabel = (file: ComposerFileAttachment) => `Remove ${file.name}, not kept`;

/** A photo storage refused: picking it again goes in as a new photo, never into this row. */
function isLostPhoto(file: ComposerFileAttachment): boolean {
  return (
    composerFileNeedsReattach(file) &&
    classifyComposerAttachmentFile({ name: file.name, type: file.mimeType }) === "image"
  );
}

/** Asks the draft store to keep this draft's unsaved images as markers to attach again. */
function keepUnsavedImageMarkers(target: string) {
  useComposerDraftStore.setState((state) => {
    const draft = state.draftsByThreadKey[target];
    if (draft === undefined || draft.keepUnsavedImageMarkers === true) return state;
    return {
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [target]: { ...draft, keepUnsavedImageMarkers: true },
      },
    };
  });
}

const NONE: ReadonlyArray<never> = [];
const NO_PROMPT = { current: "" };
const NO_EDITOR = { current: null };
const NOT_REVERTING = { current: false };
const noop = () => {};
/** A ref whose value is read each time it is used. Outside the hook: the React Compiler has no getters. */
const readAtUse = <T,>(read: () => T) => ({
  get current() {
    return read();
  },
});
const noCopy = () => Promise.resolve();

/** T3's paperclip with its own hidden file input, for a Kin composer. */
export function KinAttachButton(props: {
  readonly addComposerAttachments: (files: File[]) => Promise<boolean>;
  readonly focusComposer: () => void;
  /** Money's Add › Bills: one line beside the paperclip until files are attached. */
  readonly pickOnArrival?: {
    readonly ask: boolean;
    readonly asked: () => void;
    readonly line: string;
  };
}) {
  const input = useRef<HTMLInputElement>(null);
  const ask = props.pickOnArrival?.ask === true;
  const asked = props.pickOnArrival?.asked;
  const [line, setLine] = useState(ask ? (props.pickOnArrival?.line ?? null) : null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a browser opens a picker only inside a click, so this opens it only while the click that opened the chat still counts
  useEffect(() => {
    if (!ask) return;
    asked?.();
    if (navigator.userActivation?.isActive === true) input.current?.click();
  }, [ask, asked]);
  const onPickFiles = (files: File[]) => {
    const picker = input.current;
    void props.addComposerAttachments(files).then((inserted) => {
      if (picker === null || input.current !== picker) return;
      if (inserted) setLine(null);
      else props.focusComposer();
    });
  };
  return (
    <>
      <ComposerAttachInput ref={input} onPickFiles={onPickFiles} />
      <ComposerAttachButton onOpenPicker={() => input.current?.click()} />
      {line === null ? null : <span className="text-muted-foreground text-xs">{line}</span>}
    </>
  );
}
