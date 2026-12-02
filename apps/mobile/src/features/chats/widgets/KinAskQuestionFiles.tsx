import { KIN_ASK_RICH_COPY } from "@t3tools/client-runtime/kin/kinAskBlocks";
import type { EnvironmentId } from "@t3tools/contracts";
import { TextInputWrapper } from "expo-paste-input";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { ComposerAttachmentStrip } from "../../../components/ComposerAttachmentStrip";
import { AppText as Text } from "../../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../../components/ui/FilePreviewModal";
import {
  VideoPreviewModal,
  type VideoPreviewSource,
} from "../../../components/ui/VideoPreviewModal";
import { convertPastedImagesToAttachments } from "../../../lib/composerImages";
import { useNativePaste } from "../../../lib/useNativePaste";
import { useServerConfigs } from "../../../state/entities";
import { pickQuestionAttachments } from "../../../state/question-attachment-preparation";
import {
  appendComposerDraftAttachments,
  removeComposerDraftAttachment,
  useComposerDraft,
} from "../../../state/use-composer-drafts";
import { ComposerAttachmentButton } from "../../threads/ComposerAttachmentButton";

/** A question's words field that takes pasted images into its files, up to its cap. */
export function KinAskPaste(props: {
  readonly filesKey: string;
  readonly cap: number;
  readonly onOverCap: (over: boolean) => void;
  readonly children: ReactNode;
}) {
  const paste = useNativePaste((uris) => {
    void convertPastedImagesToAttachments({ uris }).then((result) =>
      props.onOverCap(
        appendComposerDraftAttachments(props.filesKey, result.attachments, {
          maxAttachments: props.cap,
        }) > 0,
      ),
    );
  });
  return <TextInputWrapper onPaste={paste}>{props.children}</TextInputWrapper>;
}

/** One question's files: the composer's strip with its previews, the attach menu, and the cap. */
export function KinAskQuestionFiles(props: {
  readonly filesKey: string;
  readonly cap: number;
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly overCap: boolean;
  readonly onOverCap: (over: boolean) => void;
}) {
  const { attachments } = useComposerDraft(props.filesKey);
  const config = useServerConfigs().get(props.environmentId);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  // A picker can finish after the card moved on; its files then stay out of this question.
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a native picker's callback checks whether its question is still on screen
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const room = Math.max(0, props.cap - attachments.length);
  const pick = async (kind: "media" | "files") => {
    const result = await pickQuestionAttachments({
      key: props.filesKey,
      kind,
      maxUploadBytes: config?.environment.capabilities.fileAttachments?.maxUploadBytes,
      isActive: () => mounted.current,
      append: (picked) =>
        appendComposerDraftAttachments(props.filesKey, picked, { maxAttachments: props.cap }),
    });
    if (mounted.current) props.onOverCap(result.rejected > 0);
  };
  return (
    <View className="gap-1.5">
      <View className="flex-row items-center gap-2">
        {config === undefined || room === 0 ? null : (
          <ComposerAttachmentButton
            disabled={props.disabled}
            supportsFiles
            onPickMedia={() => pick("media")}
            onPickFiles={() => pick("files")}
          />
        )}
        <View className="min-w-0 flex-1">
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={attachments}
            onRemove={(id) => {
              if (props.disabled) return;
              removeComposerDraftAttachment(props.filesKey, id);
              props.onOverCap(false);
            }}
            onPressPreview={setPreviewFile}
            onPressVideo={(attachment, sourceIdentifier) =>
              setPreviewVideo({ type: "local", attachment, sourceIdentifier })
            }
          />
        </View>
      </View>
      {props.overCap && room === 0 ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          textRole="footnote"
          className="text-danger-foreground"
        >
          {KIN_ASK_RICH_COPY.tooManyFiles}
        </Text>
      ) : null}
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      <VideoPreviewModal source={previewVideo} onRequestClose={() => setPreviewVideo(null)} />
    </View>
  );
}
