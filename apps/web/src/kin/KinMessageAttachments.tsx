import { kinLocalImageUrls } from "@t3tools/client-runtime/kin/kinAttachments";
import type { EnvironmentId, KinAttachment } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useSyncExternalStore } from "react";

import { useAssetUrls } from "../assets/assetUrls";
import { openExpandedImagePreview } from "../components/chat/ExpandedImageDialog";
import { GuestMessageAttachments } from "../components/chat/GuestMessageAttachments";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { cn } from "../lib/utils";
import { loadedHandoffMessageIdsAtom } from "../components/chat/optimisticUserMessages";
import { kinLocalPreviews } from "./kinOutbox";

const NO_RESOURCES: ReadonlyArray<never> = [];

/**
 * A Kin message's files, drawn as a thread message's are. The bytes load from signed asset URLs
 * the host mints per viewer; the message itself carries only names, types and sizes.
 */
export function KinMessageAttachments(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<KinAttachment>;
  /** Where image previews open; the chat mounts the dialog host under the same key. */
  readonly previewKey: string;
  /** The viewer's own message: its images show this tab's copies until the host's have loaded. */
  readonly clientMessageId?: string | undefined;
  /** Not posted yet: the host serves no upload before its message claims it, so none is asked. */
  readonly unposted?: boolean;
  /** The viewer's own message, which sits right; everyone else's files line up on the left. */
  readonly own?: boolean;
}) {
  const { attachments, clientMessageId } = props;
  const local = kinLocalImageUrls(
    attachments,
    useSyncExternalStore(kinLocalPreviews.subscribe, () => kinLocalPreviews.get(clientMessageId)),
  );
  const urls = useAssetUrls(
    props.environmentId,
    props.unposted === true
      ? NO_RESOURCES
      : attachments.map((attachment) => ({
          _tag: "attachment" as const,
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
        })),
  );
  const hostUrlById = new Map(
    props.unposted === true
      ? []
      : attachments.map((attachment, index) => [attachment.id, urls[index] ?? undefined]),
  );
  const handoff = [...local.keys()].map((id) => hostUrlById.get(id));
  const ready =
    props.unposted !== true && handoff.length > 0 && handoff.every((src) => src !== undefined);
  // No blob URLs go in: `kinLocalPreviews` owns this tab's copies and frees them on `forget`.
  const preloaded =
    useAtomValue(
      loadedHandoffMessageIdsAtom(JSON.stringify(ready ? [[clientMessageId, handoff, []]] : [])),
    ).length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees this tab's copies in the outbox's store once the host's images have loaded
  useEffect(() => {
    if (preloaded && clientMessageId !== undefined) kinLocalPreviews.forget(clientMessageId);
  }, [preloaded, clientMessageId]);
  const url = (id: string) => local.get(id) ?? hostUrlById.get(id);
  const filesReady = attachments.every(
    (attachment) => attachment.type !== "file" || url(attachment.id) !== undefined,
  );
  const openImage = (id: string) => {
    const images = attachments.flatMap((attachment) => {
      // The dialog outlives the handoff that frees local copies, so it takes the host's when minted.
      const src =
        attachment.type === "image"
          ? (hostUrlById.get(attachment.id) ?? local.get(attachment.id))
          : undefined;
      return src === undefined
        ? []
        : [{ id: attachment.id, src, name: attachment.name, mimeType: attachment.mimeType }];
    });
    const index = images.findIndex((image) => image.id === id);
    if (index < 0) return;
    openExpandedImagePreview(props.previewKey, {
      images: images.map(({ id: _id, ...image }) => image),
      index,
    });
  };
  const draw = (shown: ReadonlyArray<KinAttachment>) => (
    <GuestMessageAttachments
      attachments={shown}
      imageUrl={(attachment) => url(attachment.id)}
      onOpenImage={(attachment) => openImage(attachment.id)}
      {...(filesReady ? { fileHref: (file) => url(file.id) ?? "" } : {})}
    />
  );
  const images = attachments.filter((attachment) => attachment.type !== "file");
  // T3's strip aligns rows of different widths to the right edge, as a sent message's. One strip
  // per file lets everyone else's rows share the left edge, and a long name truncate in the column
  // with the whole name in a tooltip.
  return (
    <div className={cn("flex flex-col gap-2", props.own === true ? "items-end" : "items-start")}>
      {images.length > 0 ? draw(images) : null}
      {attachments.map((file) =>
        file.type !== "file" ? null : (
          <SharedTooltipTrigger
            key={file.id}
            label={file.name}
            render={<div className="max-w-full [&>div>*]:max-w-full" />}
          >
            {draw([file])}
          </SharedTooltipTrigger>
        ),
      )}
    </div>
  );
}
