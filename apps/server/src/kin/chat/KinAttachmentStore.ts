import { KinChatError, type KinAttachment } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { forgetPendingAttachment, type PendingUploadOwner } from "../../assets/AttachmentUpload.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import {
  createAttachmentId,
  isKinAttachmentId,
  KIN_ATTACHMENT_ID_PREFIX,
  parseAttachmentFileExtension,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { pageImageId } from "../lead/turn/content.ts";
import { PDF_PAGE_IMAGES } from "../lead/turn/pdfPageImages.ts";
import { billPhotoPreviewPath } from "../work/billPhotoForModel.ts";

// Kin's files sit beside threads' in the attachments directory, under their own id prefix.
const KIN_ATTACHMENT_OWNER = KIN_ATTACHMENT_ID_PREFIX.slice(0, -1);
export { KIN_ATTACHMENT_ID_PREFIX };
export const KIN_MAIL_FILE_OWNER = `${KIN_ATTACHMENT_ID_PREFIX}mail`;

/** The page images a turn drew of a stored PDF (`turn/content.ts`) go with it. */
const pagesOf = (attachmentId: string) =>
  parseAttachmentFileExtension(attachmentId) === "pdf"
    ? Array.from({ length: PDF_PAGE_IMAGES.pagesPerTurn }, (_, index) =>
        pageImageId(attachmentId, index + 1),
      ).filter((id) => id !== null)
    : [];

const refused = (message: string) => new KinChatError({ reason: "invalid_state", message });

export interface ClaimedKinAttachments {
  readonly attachments: ReadonlyArray<KinAttachment>;
  readonly claimed: AttachmentClaims.ClaimedAttachments;
}

/**
 * Moves a person's uploads out of the pending pool and into Kin's keeping, through the same
 * claim a thread message uses. A message row is written only after its files are claimed.
 */
export class KinAttachmentStore extends Context.Service<
  KinAttachmentStore,
  {
    /** Only `owner`'s own uploads, each moved so that one upload lands in one message at most. */
    readonly claim: (
      attachments: ReadonlyArray<KinAttachment>,
      owner: PendingUploadOwner,
    ) => Effect.Effect<ClaimedKinAttachments, KinChatError>;
    /** Puts back the uploads of a message that was never written. */
    readonly release: (claimed: ClaimedKinAttachments) => Effect.Effect<void>;
    /** Drops the pending uploads a written message no longer needs. */
    readonly discardPending: (attachments: ReadonlyArray<KinAttachment>) => Effect.Effect<void>;
    /** Keeps a page an agent wrote as a new file of Kin's, never replacing one. */
    readonly storePage: (html: string) => Effect.Effect<string, KinChatError>;
    readonly storeFile: (
      bytes: Uint8Array,
      extension: "pdf" | "txt",
    ) => Effect.Effect<string, KinChatError>;
    /** Keeps a picture Kin drew as a new image file of Kin's, read as any chat image is. */
    readonly storeImage: (
      bytes: Uint8Array,
      extension?: "png" | "jpg" | "webp",
    ) => Effect.Effect<string, KinChatError>;
    /** Deletes Kin's stored files by id, for good; one already gone is not an error. */
    readonly remove: (attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("t3/kin/chat/KinAttachmentStore") {}

export const layer = Layer.effect(
  KinAttachmentStore,
  Effect.gen(function* () {
    const context = Context.mergeAll(
      Context.make(ServerConfig.ServerConfig, yield* ServerConfig.ServerConfig),
      Context.make(FileSystem.FileSystem, yield* FileSystem.FileSystem),
      Context.make(DocumentText.DocumentText, yield* DocumentText.DocumentText),
    );
    const { attachmentsDir } = Context.get(context, ServerConfig.ServerConfig);
    const fs = Context.get(context, FileSystem.FileSystem);
    const save = Effect.fnUntraced(function* (
      content: string | Uint8Array,
      extension: string,
      kind: "page" | "file" | "picture",
    ) {
      // A picture's id has no extension suffix, just as for an uploaded image.
      const id = createAttachmentId(
        KIN_ATTACHMENT_OWNER,
        kind === "picture" ? undefined : extension,
      );
      const filePath =
        id === null
          ? null
          : resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${id}.${extension}` });
      const message = `The ${kind} could not be saved.`;
      if (id === null || filePath === null) return yield* refused(message);
      yield* fs.makeDirectory(attachmentsDir, { recursive: true }).pipe(
        Effect.andThen(
          typeof content === "string"
            ? fs.writeFileString(filePath, content, { flag: "wx" })
            : fs.writeFile(filePath, content, { flag: "wx" }),
        ),
        Effect.tapError((cause) =>
          kind === "file"
            ? Effect.void
            : Effect.logWarning(
                `Kin could not save a ${kind === "page" ? "visual" : kind}.`,
                cause,
              ),
        ),
        Effect.mapError(() => refused(message)),
      );
      return id;
    });
    return KinAttachmentStore.of({
      claim: Effect.fn("KinAttachmentStore.claim")(function* (attachments, owner) {
        // Only this caller's fresh uploads: a stored id from another chat is never re-attached.
        if (!attachments.every(AttachmentClaims.attachmentIsPendingUpload))
          return yield* refused("Attachments must be new uploads.");
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: KIN_ATTACHMENT_OWNER,
          attachments,
          owner,
          move: true,
        }).pipe(
          Effect.provideContext(context),
          Effect.mapError((error) => refused(error.message)),
        );
        return {
          claimed,
          // The claim keeps order and kind; it renames the id and normalises name and type.
          attachments: attachments.flatMap((attachment, index) => {
            const stored = claimed.attachments[index];
            return stored === undefined
              ? []
              : [{ ...attachment, id: stored.id, name: stored.name, mimeType: stored.mimeType }];
          }),
        };
      }),
      release: Effect.fn("KinAttachmentStore.release")(({ claimed, attachments }) =>
        AttachmentClaims.releaseClaimedAttachments([
          ...claimed.claimedPaths,
          ...attachments.flatMap(({ id }) => billPhotoPreviewPath(attachmentsDir, id) ?? []),
        ]).pipe(
          Effect.andThen(AttachmentClaims.restoreMovedAttachments(claimed.moved)),
          Effect.provideContext(context),
        ),
      ),
      discardPending: Effect.fn("KinAttachmentStore.discardPending")((attachments) =>
        Effect.forEach(attachments, (attachment) => forgetPendingAttachment(attachment.id), {
          discard: true,
        }).pipe(Effect.provideContext(context)),
      ),
      storePage: Effect.fn("KinAttachmentStore.storePage")((html) => save(html, "html", "page")),
      storeFile: Effect.fn("KinAttachmentStore.storeFile")((bytes, extension) =>
        save(bytes, extension, "file"),
      ),
      storeImage: Effect.fn("KinAttachmentStore.storeImage")((bytes, extension = "png") =>
        save(bytes, extension, "picture"),
      ),
      remove: Effect.fn("KinAttachmentStore.remove")((attachmentIds) =>
        AttachmentClaims.releaseClaimedAttachments(
          attachmentIds.filter(isKinAttachmentId).flatMap((attachmentId) => {
            const originals = [attachmentId, ...pagesOf(attachmentId)]
              .map((id) => resolveAttachmentPathById({ attachmentsDir, attachmentId: id }))
              .filter((path) => path !== null);
            return [
              ...originals,
              ...(["bill", "chat"] as const).flatMap(
                (kind) => billPhotoPreviewPath(attachmentsDir, attachmentId, kind) ?? [],
              ),
            ];
          }),
        ).pipe(Effect.provideContext(context)),
      ),
    });
  }),
);
