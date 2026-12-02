import { useAtomValue } from "@effect/atom-react";
import {
  KIN_ASK_FOR_COPY,
  kinAskDraftHeld,
  kinAskDraftHold,
  kinAskStep,
  kinAskSubmit,
  type KinAskAddressee,
  type KinAskButtonView,
  type KinAskDrafts,
  type KinAskFilled,
  type KinAskInputView,
  type KinAskQuestionDraft,
  type KinAskShowView,
  type KinAskView,
  type KinAskViewer,
} from "@t3tools/client-runtime/kin/kinAskBlocks";
import {
  KIN_CHOICE_DISMISS_COPY,
  kinAskHistoryQuestion,
} from "@t3tools/client-runtime/kin/kinChoicePresentation";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import type {
  EnvironmentId,
  KinAskQuestionBlock,
  KinAskSubmit,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { CheckIcon, FileTextIcon, PaperclipIcon } from "lucide-react";
import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";

import { useAssetUrls } from "../assets/assetUrls";
import { ComposerAttachInput } from "../components/chat/ComposerAttachmentStrip";
import { QuestionAnswerHistory } from "../components/chat/QuestionAnswerHistory";
import { QuestionOptions } from "../components/chat/QuestionOptions";
import { useOptionDigitKeys } from "../components/chat/useOptionDigitKeys";
import { Badge } from "../components/ui/badge";
import { Button, InlineButton } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  releaseDraftAttachment,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../lib/attachmentUploadQueue";
import { cn, randomUUID } from "../lib/utils";
import { kinClient } from "./kinClient";
import { KinComposerAttachmentStrip, useKinComposerAttachments } from "./KinComposerAttachments";
import { kinAttachmentTarget } from "./kinDraft";
import { useKinOwnerLevelKnown } from "./useKinOwnerLevel";

const KIN_ASK_WEB_COPY = {
  ...KIN_ASK_FOR_COPY,
  addFile: "Add a file",
  changeFile: "Change file",
  uploading: (name: string) => `Uploading ${name}…`,
  uploadFailed: (name: string) => `${name} didn't upload. Add it again.`,
} as const;

/**
 * Who looks at an ask card. Only owner level matters to the view model; a host's owner session is
 * always owner level, and a chat-only one reads it from the host (`useKinOwnerLevelKnown`).
 */
export function useKinAskViewer(
  environmentId: EnvironmentId,
  personId: KinPersonId | null,
): KinAskViewer {
  const ownerLevel = useKinOwnerLevelKnown(environmentId);
  return {
    personId,
    access: ownerLevel === undefined ? null : ownerLevel ? "owner" : "member",
  };
}

/** "For Rhea Kapoor" or "For owner or co-owner": whom the card asks, at its top. */
export function KinAskFor(props: {
  readonly addressedTo: KinAskAddressee;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const { addressedTo } = props;
  const personId = addressedTo.kind === "person" ? (addressedTo.personIds[0] ?? null) : null;
  if (addressedTo.kind === "owner_level")
    return <p className="text-xs text-muted-foreground">{KIN_ASK_WEB_COPY.forOwners}</p>;
  if (personId === null) return null;
  return (
    <KinAskForPerson
      personId={personId}
      environmentId={props.environmentId}
      orgId={props.orgId}
      viewerPersonId={props.viewerPersonId}
    />
  );
}

function KinAskForPerson(props: {
  readonly personId: KinPersonId;
  readonly environmentId: EnvironmentId;
  readonly orgId: KinOrgId;
  readonly viewerPersonId: KinPersonId | null;
}) {
  const people = useAtomValue(
    kinClient.people({ environmentId: props.environmentId, input: { orgId: props.orgId } }),
  );
  const name = Option.getOrNull(AsyncResult.value(people))?.people.find(
    (person) => person.personId === props.personId,
  )?.displayName;
  const text =
    name !== undefined
      ? KIN_ASK_WEB_COPY.forPerson(name)
      : props.personId === props.viewerPersonId
        ? KIN_ASK_WEB_COPY.forYou
        : null;
  return text === null ? null : <p className="text-xs text-muted-foreground">{text}</p>;
}

// Blocks carry no ids; what each says is stable for one revision of the card.
const showKey = (block: KinAskShowView) => {
  switch (block.kind) {
    case "text":
    case "fallback":
      return `${block.kind}:${block.text}`;
    case "figure":
      return `figure:${block.name}`;
    case "table":
      return `table:${block.rows.map((row) => row.label).join("|")}`;
    case "file":
      return `file:${block.attachmentId}`;
  }
};

/** What the card shows, in the host's order: words, figures, tables with what changed, files. */
export function KinAskShows(props: {
  readonly show: ReadonlyArray<KinAskShowView>;
  readonly environmentId: EnvironmentId;
}) {
  return props.show.map((block) => {
    const key = showKey(block);
    switch (block.kind) {
      case "text":
        return block.heading ? (
          <p key={key} className="pt-1 text-xs font-medium text-muted-foreground">
            {block.text}
          </p>
        ) : (
          <p key={key} className="whitespace-pre-line text-xs text-muted-foreground">
            {block.text}
          </p>
        );
      case "figure":
        return (
          <KinAskFacts key={key} rows={[{ label: block.label, value: block.value, was: null }]} />
        );
      case "table":
        return <KinAskFacts key={key} rows={block.rows} />;
      case "file":
        return <KinAskFile key={key} file={block} environmentId={props.environmentId} />;
      case "fallback":
        return (
          <p key={key} className="whitespace-pre-line text-xs text-muted-foreground">
            {block.text}
          </p>
        );
    }
  });
}

function KinAskFacts(props: {
  readonly rows: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly was: string | null;
  }>;
}) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md border border-border px-3 py-2 text-xs">
      {props.rows.map((row) => (
        <Fragment key={row.label}>
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="text-end text-foreground tabular-nums">
            {row.was === null ? null : (
              <>
                <del className="text-muted-foreground">{row.was}</del>{" "}
              </>
            )}
            <span>{row.value}</span>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function KinAskFile(props: {
  readonly file: Extract<KinAskShowView, { kind: "file" }>;
  readonly environmentId: EnvironmentId;
}) {
  const { file } = props;
  const [href] = useAssetUrls(props.environmentId, [
    {
      _tag: "attachment",
      attachmentId: file.attachmentId,
      fileName: file.name,
      mimeType: file.mimeType,
    },
  ]);
  const body = (
    <>
      <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{file.name}</span>
    </>
  );
  const box = "flex items-center gap-2 rounded-md border border-border px-3 py-2 text-xs";
  return href == null ? (
    <p className={box}>{body}</p>
  ) : (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={`${box} text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
    >
      {body}
    </a>
  );
}

/** What the card asks for: values with the host's suggestion, words, a file. */
export function KinAskInputs(props: {
  readonly ask: ReadonlyArray<KinAskInputView>;
  readonly filled: KinAskFilled;
  readonly onFill: (id: string, value: string | undefined) => void;
  /** An added file still uploading, so submit waits. */
  readonly onUploading: (id: string, uploading: boolean) => void;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
}) {
  const { ask, filled } = props;
  if (ask.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 pt-1">
      {ask.map((input) =>
        input.kind === "question" ? null : input.kind === "fallback" ? (
          <p key={`fallback:${input.text}`} className="text-xs text-muted-foreground">
            {input.text}
          </p>
        ) : input.kind === "attach" ? (
          <KinAskAttach
            key={input.id}
            input={input}
            disabled={props.disabled}
            environmentId={props.environmentId}
            onFill={(value) => props.onFill(input.id, value)}
            onUploading={(uploading) => props.onUploading(input.id, uploading)}
          />
        ) : (
          <KinAskField
            key={input.id}
            input={input}
            value={filled[input.id] ?? (input.kind === "value" ? (input.suggestion ?? "") : "")}
            disabled={props.disabled}
            onChange={(value) => props.onFill(input.id, value)}
          />
        ),
      )}
    </div>
  );
}

const INPUT_FORMAT = {
  text: { type: "text", inputMode: "text" },
  amount: { type: "text", inputMode: "decimal" },
  number: { type: "text", inputMode: "numeric" },
  date: { type: "text", inputMode: "text" },
  email: { type: "email", inputMode: "email" },
} as const;

function KinAskField(props: {
  readonly input: Extract<KinAskInputView, { kind: "value" | "words" }>;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{input.label}</Label>
      {input.kind === "words" ? (
        <Textarea
          id={id}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      ) : (
        <Input
          id={id}
          {...INPUT_FORMAT[input.format]}
          value={props.value}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.currentTarget.value)}
        />
      )}
    </div>
  );
}

/** One file for the card, uploaded as a chat's files are; the card sends only its id. */
function KinAskAttach(props: {
  readonly input: Extract<KinAskInputView, { kind: "attach" }>;
  readonly disabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly onFill: (attachmentId: string | undefined) => void;
  readonly onUploading: (uploading: boolean) => void;
}) {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ readonly id: string; readonly name: string } | null>(null);
  const upload = useAttachmentUploadStore((store) =>
    file === null ? undefined : store.uploadsByImageId[file.id],
  );
  const status =
    file === null
      ? null
      : upload === undefined || upload.status === "uploading"
        ? KIN_ASK_WEB_COPY.uploading(file.name)
        : upload.status === "failed"
          ? KIN_ASK_WEB_COPY.uploadFailed(file.name)
          : file.name;
  const pick = (chosen: File) => {
    const next = { id: randomUUID(), name: chosen.name || "file" };
    setFile(next);
    props.onFill(undefined);
    props.onUploading(true);
    startAttachmentUpload({
      environmentId: props.environmentId,
      image: {
        type: "file",
        id: next.id,
        name: next.name,
        mimeType: chosen.type || "application/octet-stream",
        sizeBytes: chosen.size,
        file: chosen,
      },
    });
    const settled = useAttachmentUploadStore.subscribe((store) => {
      const state = store.uploadsByImageId[next.id];
      if (state === undefined || state.status === "uploading") return;
      settled();
      props.onUploading(false);
      if (state.status === "ready") props.onFill(state.attachmentId);
    });
  };
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{props.input.label}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={picker}
          id={id}
          type="file"
          hidden
          onChange={(event) => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (chosen !== undefined) pick(chosen);
          }}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={props.disabled}
          onClick={() => picker.current?.click()}
        >
          <PaperclipIcon />
          {file === null ? KIN_ASK_WEB_COPY.addFile : KIN_ASK_WEB_COPY.changeFile}
        </Button>
        {status === null ? null : (
          <p
            role={upload?.status === "failed" ? "alert" : undefined}
            className="min-w-0 truncate text-xs text-muted-foreground"
          >
            {status}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The card's buttons: the main one as the product's primary button and first, the rest quiet.
 * Each one's facts line sits above the buttons, so a button is the last thing read. On a wide
 * screen they sit in one row at the card's end; on a narrow one they stack.
 */
export function KinAskButtons(props: {
  readonly buttons: ReadonlyArray<KinAskButtonView>;
  readonly pending: string | null;
  /** Nothing may be tapped right now, such as while a file uploads or the card is being re-read. */
  readonly disabled: boolean;
  readonly onTap: (button: KinAskButtonView) => void;
}) {
  const prefix = useId();
  const lineId = (button: KinAskButtonView) => `${prefix}-${button.id}`;
  return (
    <div className="flex flex-col gap-1.5 pt-1">
      {props.buttons.map((button) =>
        button.line === null ? null : (
          <p key={button.id} id={lineId(button)} className="px-1 text-xs text-muted-foreground">
            {button.line}
          </p>
        ),
      )}
      <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:justify-end">
        {props.buttons.map((button) => (
          <Button
            key={button.id}
            variant={button.main ? "default" : "outline"}
            size="sm-multiline"
            aria-busy={props.pending === button.id}
            aria-describedby={button.line === null ? undefined : lineId(button)}
            disabled={props.disabled || props.pending !== null || !button.mayTap}
            onClick={() => props.onTap(button)}
          >
            {button.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

const KIN_ASK_RICH_COPY = {
  preview: "Preview",
  hidePreview: "Hide preview",
  more: (count: number) => `${count} more`,
  none: "None of these",
  optional: "Optional",
  of: (position: number, total: number) => `${position} of ${total}`,
  next: "Next",
  back: "Back",
  change: "Change",
  changeName: (question: string) => `Change your answer to ${question}`,
  somethingElse: "Something else",
  reason: "Why this one?",
  addFiles: "Add files",
  tooManyFiles: "Too many files.",
  sendPicked: (count: number) => `Send ${count} picked`,
  sendNone: "Send: none of these",
  unsent: "Your answers weren't sent.",
} as const;

export const KIN_ASK_UNSENT = KIN_ASK_RICH_COPY.unsent;

type KinAskBlocksView = Extract<KinAskView, { kind: "blocks" }>;

export const kinAskQuestions = (view: KinAskBlocksView) =>
  view.ask.flatMap((input) => (input.kind === "question" ? [input.question] : []));

/** Where one question's files wait before Send: a composer draft of their own. */
const kinAskFilesKey = (cardId: string, questionId: string) => `ask:${cardId}:${questionId}`;

/**
 * Empties the files waiting on a card's questions. Files that never went are released; after a
 * send the answer owns them, so they are only let go of here.
 */
export function clearKinAskFiles(
  cardId: string,
  questionIds: ReadonlyArray<string>,
  release: boolean,
): void {
  const store = useComposerDraftStore.getState();
  for (const questionId of questionIds) {
    const target = kinAttachmentTarget(kinAskFilesKey(cardId, questionId));
    const draft = store.getComposerDraft(target);
    if (draft === null) continue;
    if (release)
      for (const attachment of [...draft.images, ...draft.files])
        releaseDraftAttachment(attachment);
    store.clearComposerContent(target);
  }
}

/** How many files wait on a card's questions. */
export function kinAskFileCount(cardId: string, questionIds: ReadonlyArray<string>): number {
  const store = useComposerDraftStore.getState();
  return questionIds.reduce((count, questionId) => {
    const draft = store.getComposerDraft(kinAttachmentTarget(kinAskFilesKey(cardId, questionId)));
    return count + (draft === null ? 0 : draft.images.length + draft.files.length);
  }, 0);
}

/** Each question's uploaded file ids, and whether any is still on its way. */
function useKinAskFiles(cardId: string, questions: ReadonlyArray<KinAskQuestionBlock>) {
  const drafts = useComposerDraftStore(
    useShallow((state) =>
      questions.map((question) =>
        state.getComposerDraft(kinAttachmentTarget(kinAskFilesKey(cardId, question.id))),
      ),
    ),
  );
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  return new Map(
    questions.map((question, index) => {
      const draft = drafts[index];
      const held = draft == null ? [] : [...draft.images, ...draft.files];
      const files = held.flatMap((attachment) => {
        const upload = uploads[attachment.id];
        const id =
          upload?.status === "ready"
            ? upload.attachmentId
            : attachment.type === "file"
              ? attachment.uploadedAttachmentId
              : undefined;
        return id === undefined ? [] : [id];
      });
      return [question.id, { files, uploading: files.length < held.length }] as const;
    }),
  );
}

/**
 * A card that asks questions: one at a time, the answered ones folded above with Change, then
 * one Send for every answer. Picks, words, reasons and the step are held across a re-read.
 */
export function KinAskQuestionCard(props: {
  readonly view: KinAskBlocksView;
  readonly title: string;
  /** What the card shows under its title. */
  readonly show: ReactNode;
  readonly cardId: string;
  readonly draftKey: string;
  readonly environmentId: EnvironmentId;
  readonly pending: string | null;
  readonly notice: ReactNode;
  readonly onDismiss: (() => void) | null;
  readonly onSubmit: (button: KinAskButtonView, submit: KinAskSubmit) => void;
}) {
  const { view, pending } = props;
  const questions = kinAskQuestions(view);
  const [drafts, setDrafts] = useState<KinAskDrafts>(() => kinAskDraftHeld(props.draftKey) ?? {});
  const change = (next: KinAskDrafts) => {
    setDrafts(next);
    kinAskDraftHold(props.draftKey, next);
  };
  const files = useKinAskFiles(props.cardId, questions);
  const full: KinAskDrafts = {
    ...drafts,
    questions: Object.fromEntries(
      questions.map((question) => [
        question.id,
        { ...drafts.questions?.[question.id], ...files.get(question.id) },
      ]),
    ),
  };
  const step = kinAskStep(view, full);
  const scope = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const busy = pending !== null || !view.mayTap;
  const current = step?.current;
  const draft = current === undefined ? undefined : drafts.questions?.[current.id];
  const setDraft = (patch: KinAskQuestionDraft) => {
    if (current === undefined) return;
    change({ ...drafts, questions: { ...drafts.questions, [current.id]: { ...draft, ...patch } } });
  };
  const pick = (optionValue: string) => {
    if (current === undefined || busy) return;
    setDraft({
      answer: togglePendingUserInputOptionSelection(current, draft?.answer, optionValue),
    });
  };
  const answer =
    current === undefined ? null : resolvePendingUserInputAnswer(current, draft?.answer);
  const offersNone = current?.multiSelect === true && !current.required;
  const pickNone = () => {
    if (!busy) setDraft({ answer: {} });
  };
  useOptionDigitKeys({
    enabled: current !== undefined && current.options.length > 0 && !busy,
    optionCount: current?.options.length ?? 0,
    onSelect: (index) => {
      const option = current?.options[index];
      if (option !== undefined) pick(option.value);
    },
    onZero: offersNone ? pickNone : undefined,
    scope,
  });
  if (step === null || current === undefined) return null;

  const submitButton = view.buttons.find((button) => button.does === "submit") ?? null;
  const check =
    step.action === "send" && submitButton !== null
      ? kinAskSubmit(view, submitButton.id, {}, full)
      : null;
  const problem =
    step.action === "next" ? step.problem : check?.ok === false ? check.problem : null;
  const mainLabel =
    step.action === "next"
      ? KIN_ASK_RICH_COPY.next
      : step.total === 1 && current.multiSelect && Array.isArray(answer)
        ? answer.length === 0
          ? KIN_ASK_RICH_COPY.sendNone
          : KIN_ASK_RICH_COPY.sendPicked(answer.length)
        : (submitButton?.label ?? KIN_ASK_RICH_COPY.next);
  const mainDisabled =
    busy ||
    (step.action === "next"
      ? step.problem !== null
      : submitButton === null || !submitButton.mayTap || check?.ok !== true);
  const main = () => {
    if (mainDisabled) return;
    if (step.action === "next") change({ ...drafts, step: step.index + 1 });
    else if (submitButton !== null && check?.ok === true)
      props.onSubmit(submitButton, check.submit);
  };
  const askedApart = step.total > 1 || current.question !== props.title;
  // A several-pick card's None row already says it may be left empty.
  const optional =
    current.required || offersNone ? null : (
      <Badge variant="outline">{KIN_ASK_RICH_COPY.optional}</Badge>
    );

  return (
    <div ref={scope} className="flex flex-col gap-2">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <p className="font-medium text-foreground">{props.title}</p>
          {askedApart ? null : optional}
        </div>
        {step.total > 1 ? (
          <p className="shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums">
            {KIN_ASK_RICH_COPY.of(step.position, step.total)}
          </p>
        ) : null}
      </div>
      {props.show}
      {step.folds.slice(0, step.index).map((fold, index) => {
        const question = questions[index]!;
        return (
          <div
            key={fold.questionId}
            className="flex items-baseline gap-2 border-b border-border pb-1.5 text-xs"
          >
            <span className="min-w-0 shrink text-muted-foreground">{question.question}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">{fold.text}</span>
            <InlineButton
              aria-label={KIN_ASK_RICH_COPY.changeName(question.question)}
              disabled={busy}
              onClick={() => change({ ...drafts, step: index })}
            >
              {KIN_ASK_RICH_COPY.change}
            </InlineButton>
          </div>
        );
      })}
      {askedApart ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <p className="text-foreground">{current.question}</p>
          {optional}
        </div>
      ) : null}
      {current.options.length === 0 ? null : (
        <div className="-ms-2 sm:-ms-1.5">
          <QuestionOptions
            key={current.id}
            question={current}
            selected={current.options.map((option) =>
              isPendingUserInputOptionSelected(current, draft?.answer, option.value),
            )}
            disabled={busy}
            textAlign="text-start"
            cwd={undefined}
            onSelect={pick}
            foldPreviews={{ show: KIN_ASK_RICH_COPY.preview, hide: KIN_ASK_RICH_COPY.hidePreview }}
            foldRows={current.multiSelect ? { after: 4, more: KIN_ASK_RICH_COPY.more } : undefined}
            noneRow={
              offersNone
                ? {
                    label: KIN_ASK_RICH_COPY.none,
                    selected: Array.isArray(answer) && answer.length === 0,
                    onSelect: pickNone,
                  }
                : undefined
            }
          />
        </div>
      )}
      {current.allowCustomAnswer ? (
        <Textarea
          key={`${current.id}:words`}
          aria-label={
            current.options.length === 0 ? current.question : KIN_ASK_RICH_COPY.somethingElse
          }
          placeholder={current.options.length === 0 ? undefined : KIN_ASK_RICH_COPY.somethingElse}
          value={draft?.answer?.customAnswer ?? ""}
          disabled={busy}
          onChange={(event) =>
            setDraft({
              answer: setPendingUserInputCustomAnswer(
                current,
                draft?.answer,
                event.currentTarget.value,
              ),
            })
          }
        />
      ) : null}
      {step.needsReason ? (
        <div className="flex flex-col gap-1">
          <Label htmlFor={reasonId}>{KIN_ASK_RICH_COPY.reason}</Label>
          <Textarea
            id={reasonId}
            value={draft?.reason ?? ""}
            disabled={busy}
            onChange={(event) => setDraft({ reason: event.currentTarget.value })}
          />
        </div>
      ) : null}
      {current.files === undefined ? null : (
        <KinAskQuestionFiles
          key={current.id}
          filesKey={kinAskFilesKey(props.cardId, current.id)}
          cap={current.files}
          environmentId={props.environmentId}
          disabled={busy}
        />
      )}
      {props.notice}
      {problem === null || problem.kind === "required-question" ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          {problem.message}
        </p>
      )}
      {/* Narrow: the status and Dismiss on one line, then the main button and Back full width. */}
      <div className="flex flex-col gap-1.5 pt-1 sm:flex-row sm:items-center sm:gap-2">
        <div className="flex items-center gap-2 sm:contents">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">{view.status}</p>
          {props.onDismiss === null ? null : (
            <Button
              variant="ghost-muted"
              size="xs"
              aria-label={KIN_CHOICE_DISMISS_COPY.dismissName}
              disabled={pending !== null}
              onClick={props.onDismiss}
            >
              {KIN_CHOICE_DISMISS_COPY.dismiss}
            </Button>
          )}
        </div>
        <div className="flex flex-col sm:order-2">
          <Button
            size="sm"
            aria-busy={submitButton !== null && pending === submitButton.id}
            disabled={mainDisabled}
            onClick={main}
          >
            {mainLabel}
          </Button>
        </div>
        {step.index === 0 ? null : (
          <div className="flex flex-col sm:order-1">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => change({ ...drafts, step: step.index - 1 })}
            >
              {KIN_ASK_RICH_COPY.back}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** One question's files: the composer's strip, Add files, and its cap. */
function KinAskQuestionFiles(props: {
  readonly filesKey: string;
  readonly cap: number;
  readonly environmentId: EnvironmentId;
  readonly disabled: boolean;
}) {
  const state = useKinComposerAttachments({
    environmentId: props.environmentId,
    draftKey: props.filesKey,
  });
  const picker = useRef<HTMLInputElement>(null);
  const [overCap, setOverCap] = useState(false);
  const room = Math.max(0, props.cap - state.count);
  const add = (chosen: File[]) => {
    setOverCap(chosen.length > room);
    return state.add(chosen.slice(0, room));
  };
  const refusal = overCap && room === 0 ? KIN_ASK_RICH_COPY.tooManyFiles : state.refusal;
  return (
    <div className="flex flex-col gap-1.5">
      <KinComposerAttachmentStrip
        environmentId={props.environmentId}
        draftKey={props.filesKey}
        state={state}
        inset={false}
      />
      <div className="flex flex-wrap items-center gap-2">
        <ComposerAttachInput ref={picker} addComposerAttachments={add} focusComposer={noop} />
        {room === 0 || !state.canAttach ? null : (
          <Button
            variant="outline"
            size="sm"
            disabled={props.disabled}
            onClick={() => picker.current?.click()}
          >
            <PaperclipIcon />
            {KIN_ASK_RICH_COPY.addFiles}
          </Button>
        )}
        {refusal === null ? null : (
          <p role="alert" className="text-xs text-destructive-foreground">
            {refusal}
          </p>
        )}
      </div>
    </div>
  );
}

const noop = () => {};

/**
 * An answered rich ask as one quiet line: who answered, what, and the answers in short. A press
 * folds open every question with its answer and files, in place.
 */
export function KinAskAnsweredLine(props: {
  readonly view: KinAskBlocksView;
  readonly title: string;
  /** "You answered: Taxi, Hotel · Yes · 2 files", from `kinAskEnded`. */
  readonly outcome: string;
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  const { reply } = props.view;
  const split = props.outcome.match(/^(.*? answered)(?:: (.*)|\.)$/);
  const line =
    split === null ? (
      props.outcome
    ) : (
      <>
        {split[1]} <span className="font-medium text-foreground">{props.title}</span>
        {split[2] === undefined ? "." : `: ${split[2]}`}
      </>
    );
  const body = (
    <>
      <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
      <span className="min-w-0 flex-1 truncate">{line}</span>
    </>
  );
  const row =
    "flex w-full items-start gap-2 rounded-md px-1 py-1 text-start text-xs text-muted-foreground";
  return (
    <section aria-label={`${props.title}. ${props.outcome}`}>
      {reply === undefined ? (
        <p className={row}>{body}</p>
      ) : (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            row,
            "outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            open && "bg-muted/40",
          )}
        >
          {body}
        </button>
      )}
      {open && reply !== undefined ? (
        <div className="pb-1">
          <QuestionAnswerHistory
            environmentId={props.environmentId}
            answer={reply}
            questions={kinAskQuestions(props.view).map(kinAskHistoryQuestion)}
          />
        </div>
      ) : null}
    </section>
  );
}
