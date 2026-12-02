import { useAtomValue } from "@effect/atom-react";
import { kinBodyMarkdown } from "@t3tools/client-runtime/kin/kinChatFeed";
import {
  KIN_ASK_RICH_COPY,
  kinAskDraftHeld,
  kinAskDraftHold,
  kinAskStep,
  kinAskSubmit,
  type KinAskButtonView,
  type KinAskDrafts,
  type KinAskQuestionDraft,
  type KinAskView,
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
import {
  ChatAttachmentId,
  type EnvironmentId,
  type KinAskQuestionBlock,
  type KinAskSubmit,
  type KinOrgId,
  type KinWidgetId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import {
  lazy,
  Suspense,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Pressable,
  ScrollView,
  View,
  type TextInputInstance,
  type ViewInstance,
} from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Sheet } from "../../../components/ui/Sheet";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../../native/SelectableMarkdownText";
import {
  clearComposerDraftContent,
  composerDraftsAtom,
  getComposerDraftSnapshot,
  scheduleUnusedComposerAttachmentCleanup,
} from "../../../state/use-composer-drafts";
import { useMarkdownPreviewStyles } from "../../files/FileMarkdownPreview";
import { QuestionAnswerHistory } from "../../threads/QuestionAnswerHistory";
import { QuestionOptionRow } from "../../threads/QuestionOptionRow";
import { KinChatRevealContext } from "../components/KinChatReveal";
import { kinDraftKey } from "../state/kinDraftKey";

// Pickers, paste and file previews load native modules; they load when a question takes files.
const KinAskQuestionFiles = lazy(async () => ({
  default: (await import("./KinAskQuestionFiles")).KinAskQuestionFiles,
}));
const KinAskPaste = lazy(async () => ({
  default: (await import("./KinAskQuestionFiles")).KinAskPaste,
}));

type KinAskBlocksView = Extract<KinAskView, { kind: "blocks" }>;

export const kinAskQuestions = (view: KinAskBlocksView) =>
  view.ask.flatMap((input) => (input.kind === "question" ? [input.question] : []));

/** Where one question's files wait before Send: a Kin draft of their own, uploaded as added. */
const filesKey = (
  environmentId: EnvironmentId,
  orgId: KinOrgId,
  widgetId: KinWidgetId,
  questionId: string,
) => kinDraftKey(environmentId, orgId, `ask-${widgetId}-${questionId}`);

/** How many files wait on a card's questions, sent or not. */
export function kinAskQuestionFileCount(
  environmentId: EnvironmentId,
  orgId: KinOrgId,
  widgetId: KinWidgetId,
  questionIds: ReadonlyArray<string>,
): number {
  return questionIds.reduce(
    (count, id) =>
      count +
      getComposerDraftSnapshot(filesKey(environmentId, orgId, widgetId, id)).attachments.length,
    0,
  );
}

/**
 * Empties the files waiting on a card's questions. Files that never went are released; after a
 * send the answer owns their uploads, so only this phone's copies are let go of.
 */
export function clearKinAskQuestionFiles(
  environmentId: EnvironmentId,
  orgId: KinOrgId,
  widgetId: KinWidgetId,
  questionIds: ReadonlyArray<string>,
  release: boolean,
): void {
  for (const id of questionIds) {
    const key = filesKey(environmentId, orgId, widgetId, id);
    const { attachments } = getComposerDraftSnapshot(key);
    if (attachments.length === 0) continue;
    if (release) {
      clearComposerDraftContent(key);
      continue;
    }
    clearComposerDraftContent(key, { deferAttachmentCleanup: true });
    scheduleUnusedComposerAttachmentCleanup(
      attachments.map(
        ({ uploadedAttachmentId: _id, uploadEnvironmentId: _environment, ...local }) => local,
      ),
    );
  }
}

const sameLists = (a: unknown, b: unknown) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((one, index) => one === b[index]);
const NO_FILES: ReadonlyArray<never> = [];
// Keys joined by newlines: one card's questions, read together, changing only with their files.
const questionFilesAtom = Atom.family((keys: string) =>
  Atom.make((get) =>
    keys.split("\n").map((key) => get(composerDraftsAtom)[key]?.attachments ?? NO_FILES),
  ).pipe(Atom.withEquality(sameLists)),
);

/** Each question's uploaded file ids, and whether any is still on its way. */
function useKinAskFiles(
  environmentId: EnvironmentId,
  orgId: KinOrgId,
  widgetId: KinWidgetId,
  questions: ReadonlyArray<KinAskQuestionBlock>,
) {
  const held = useAtomValue(
    questionFilesAtom(
      questions.map((question) => filesKey(environmentId, orgId, widgetId, question.id)).join("\n"),
    ),
  );
  return new Map(
    questions.map((question, index) => {
      const attachments = held[index] ?? NO_FILES;
      const files = attachments.flatMap((attachment) =>
        attachment.uploadedAttachmentId !== undefined &&
        attachment.uploadEnvironmentId === environmentId
          ? [ChatAttachmentId.make(attachment.uploadedAttachmentId)]
          : [],
      );
      return [question.id, { files, uploading: files.length < attachments.length }] as const;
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
  /** Whom it asks and who asked, above the title. */
  readonly header: ReactNode;
  /** What the card shows under its title. */
  readonly show: ReactNode;
  readonly widgetId: KinWidgetId;
  readonly orgId: KinOrgId;
  readonly draftKey: string;
  readonly environmentId: EnvironmentId;
  readonly pending: string | null;
  readonly notice: ReactNode;
  readonly onDismiss: (() => void) | null;
  readonly dismissing: boolean;
  readonly onSubmit: (button: KinAskButtonView, submit: KinAskSubmit) => void;
}) {
  const { view, pending, environmentId } = props;
  const questions = kinAskQuestions(view);
  const [drafts, setDrafts] = useState<KinAskDrafts>(() => kinAskDraftHeld(props.draftKey) ?? {});
  const change = (next: KinAskDrafts) => {
    setDrafts(next);
    kinAskDraftHold(props.draftKey, next);
  };
  const files = useKinAskFiles(environmentId, props.orgId, props.widgetId, questions);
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
  const [openPreview, setOpenPreview] = useState<string | null>(null);
  const [allRows, setAllRows] = useState(false);
  // The question whose last pick or paste had more files than fit.
  const [overCap, setOverCap] = useState<string | null>(null);
  const reveal = use(KinChatRevealContext);
  // Send and Back: kept above the keyboard while a field of this card is typed in, in a chat.
  const footer = useRef<ViewInstance>(null);
  const keepFooterInView = () => {
    if (reveal !== null && footer.current !== null) reveal.aboveKeyboard(footer.current);
  };
  const busy = pending !== null || !view.mayTap;
  const current = step?.current;
  if (step === null || current === undefined) return null;

  const draft = drafts.questions?.[current.id];
  const setDraft = (patch: KinAskQuestionDraft) =>
    change({ ...drafts, questions: { ...drafts.questions, [current.id]: { ...draft, ...patch } } });
  const go = (index: number) => {
    setOpenPreview(null);
    setAllRows(false);
    change({ ...drafts, step: index });
  };
  const answer = resolvePendingUserInputAnswer(current, draft?.answer);
  const offersNone = current.multiSelect === true && current.required !== true;
  const noneChosen = offersNone && Array.isArray(answer) && answer.length === 0;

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
    if (step.action === "next") go(step.index + 1);
    else if (submitButton !== null && check?.ok === true)
      props.onSubmit(submitButton, check.submit);
  };
  const askedApart = step.total > 1 || current.question !== props.title;
  // A several-pick question's None row already says it may be left empty.
  const optional = current.required || offersNone ? null : <OptionalTag />;
  // Past four, a several-pick list folds the rest; a picked row always shows.
  const folded = current.multiSelect && !allRows && current.options.length > 4;
  const shown = current.options.filter(
    (option, index) =>
      !folded ||
      index < 4 ||
      isPendingUserInputOptionSelected(current, draft?.answer, option.value),
  );

  return (
    <View className="gap-2.5">
      {props.header}
      <View className="flex-row items-start gap-3">
        <Text
          textRole="headline"
          accessibilityRole="header"
          className="min-w-0 flex-1 font-t3-bold text-foreground"
        >
          {props.title}
        </Text>
        {step.total > 1 ? (
          <Text textRole="footnote" className="pt-0.5 text-foreground-muted" style={TABULAR}>
            {KIN_ASK_RICH_COPY.of(step.position, step.total)}
          </Text>
        ) : askedApart ? null : (
          optional
        )}
      </View>
      {props.show}
      {step.folds.slice(0, step.index).map((fold, index) => {
        const question = questions[index]!;
        return (
          <View
            key={fold.questionId}
            className="flex-row items-center gap-2 border-b border-border-subtle"
          >
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 shrink text-foreground-muted"
            >
              {question.question}
            </Text>
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-medium text-foreground"
            >
              {fold.text}
            </Text>
            <Button
              label={KIN_ASK_RICH_COPY.change}
              accessibilityLabel={KIN_ASK_RICH_COPY.changeName(question.question)}
              tone="text"
              disabled={busy}
              onPress={() => go(index)}
            />
          </View>
        );
      })}
      {askedApart ? (
        <View className="gap-1.5 pt-1">
          <Text textRole="body" className="text-foreground">
            {current.question}
          </Text>
          {optional === null ? null : <View className="flex-row">{optional}</View>}
        </View>
      ) : null}
      {current.options.length === 0 ? null : (
        <View accessibilityRole={current.multiSelect ? undefined : "radiogroup"} className="gap-2">
          {shown.map((option) => (
            <QuestionOptionRow
              key={option.value}
              multiSelect={current.multiSelect === true}
              label={option.label}
              description={option.description}
              selected={isPendingUserInputOptionSelected(current, draft?.answer, option.value)}
              disabled={busy}
              setDirection={undefined}
              mark
              muted={noneChosen}
              onPress={() =>
                setDraft({
                  answer: togglePendingUserInputOptionSelection(
                    current,
                    draft?.answer,
                    option.value,
                  ),
                })
              }
              preview={
                option.preview === undefined ? null : (
                  <OptionPreview
                    markdown={option.preview}
                    open={openPreview === option.value}
                    // One at a time, so Send stays near on a phone.
                    onToggle={() =>
                      setOpenPreview((was) => (was === option.value ? null : option.value))
                    }
                  />
                )
              }
            />
          ))}
          {folded && shown.length < current.options.length ? (
            <View className="flex-row">
              <Button
                label={KIN_ASK_RICH_COPY.more(current.options.length - shown.length)}
                icon="chevron.down"
                tone="text"
                onPress={() => setAllRows(true)}
              />
            </View>
          ) : null}
          {offersNone ? (
            <View className="gap-2 border-t border-border-subtle pt-2">
              <QuestionOptionRow
                multiSelect
                label={KIN_ASK_RICH_COPY.none}
                selected={noneChosen}
                disabled={busy}
                setDirection={undefined}
                mark
                onPress={() => setDraft({ answer: {} })}
              />
            </View>
          ) : null}
        </View>
      )}
      {current.allowCustomAnswer ? (
        <QuestionWords
          // A new question is a new field; its words come from the held draft.
          key={current.id}
          label={current.options.length === 0 ? current.question : KIN_ASK_RICH_COPY.somethingElse}
          placeholder={current.options.length === 0 ? undefined : KIN_ASK_RICH_COPY.somethingElse}
          value={draft?.answer?.customAnswer ?? ""}
          disabled={busy}
          onFocus={keepFooterInView}
          paste={
            current.files === undefined
              ? null
              : {
                  filesKey: filesKey(environmentId, props.orgId, props.widgetId, current.id),
                  cap: current.files,
                  onOverCap: (over) => setOverCap(over ? current.id : null),
                }
          }
          onChangeText={(text) =>
            setDraft({ answer: setPendingUserInputCustomAnswer(current, draft?.answer, text) })
          }
        />
      ) : null}
      {step.needsReason ? (
        <View className="gap-1">
          <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
            {KIN_ASK_RICH_COPY.reason}
          </Text>
          <TextInput
            key={`${current.id}:reason`}
            accessibilityLabel={KIN_ASK_RICH_COPY.reason}
            defaultValue={draft?.reason ?? ""}
            editable={!busy}
            multiline
            textAlignVertical="top"
            onFocus={keepFooterInView}
            onChangeText={(reason) => setDraft({ reason })}
            className="min-h-[72px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
          />
        </View>
      ) : null}
      {current.files === undefined ? null : (
        <Suspense fallback={null}>
          <KinAskQuestionFiles
            key={current.id}
            filesKey={filesKey(environmentId, props.orgId, props.widgetId, current.id)}
            cap={current.files}
            environmentId={environmentId}
            disabled={busy}
            overCap={overCap === current.id}
            onOverCap={(over) => setOverCap(over ? current.id : null)}
          />
        </Suspense>
      )}
      {props.notice}
      {problem === null || problem.kind === "required-question" ? null : (
        <Text
          accessibilityLiveRegion="polite"
          textRole="footnote"
          className="text-foreground-muted"
        >
          {problem.message}
        </Text>
      )}
      <View ref={footer} collapsable={false} className="gap-2 pt-1">
        <View className="flex-row items-center gap-2">
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
            {view.status}
          </Text>
          {props.onDismiss === null ? null : (
            <Button
              label={KIN_CHOICE_DISMISS_COPY.dismiss}
              accessibilityLabel={KIN_CHOICE_DISMISS_COPY.dismissName}
              tone="text"
              loading={props.dismissing}
              disabled={pending !== null && !props.dismissing}
              onPress={props.onDismiss}
            />
          )}
        </View>
        <Button
          label={mainLabel}
          tone="primary"
          fullWidth
          loading={submitButton !== null && pending === submitButton.id}
          disabled={mainDisabled}
          onPress={main}
        />
        {step.index === 0 ? null : (
          <Button
            label={KIN_ASK_RICH_COPY.back}
            tone="outline"
            fullWidth
            disabled={busy}
            onPress={() => go(step.index - 1)}
          />
        )}
      </View>
    </View>
  );
}

const TABULAR = { fontVariant: ["tabular-nums" as const] };

function OptionalTag() {
  return (
    <View className="self-start rounded-full border border-border px-2 py-0.5">
      <Text textRole="caption" className="text-foreground-muted">
        {KIN_ASK_RICH_COPY.optional}
      </Text>
    </View>
  );
}

/** A choice's preview, folded under a Preview toggle; only web links open. */
function OptionPreview(props: {
  readonly markdown: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const styles = useMarkdownPreviewStyles();
  return (
    <View className="gap-1.5">
      <View className="flex-row">
        <Button
          label={props.open ? KIN_ASK_RICH_COPY.hidePreview : KIN_ASK_RICH_COPY.preview}
          icon={props.open ? "chevron.down" : "chevron.right"}
          tone="text"
          onPress={props.onToggle}
        />
      </View>
      {props.open ? (
        <View className="rounded-xl border border-border-subtle px-3 py-2">
          <SelectableMarkdownText
            markdown={kinBodyMarkdown(props.markdown)}
            textStyle={styles.nativeTextStyle}
            selectable
            onLinkPress={(href) => {
              if (/^https?:/i.test(href)) void tryOpenExternalUrl(href);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * A question's words: the native field owns its text, so iOS keeps a pending autocorrection; a
 * pick that clears the words clears the field. On a question with files, a pasted image joins them.
 */
function QuestionWords(props: {
  readonly label: string;
  readonly placeholder: string | undefined;
  readonly value: string;
  readonly disabled: boolean;
  readonly onFocus: () => void;
  readonly paste: Omit<ComponentProps<typeof KinAskPaste>, "children"> | null;
  readonly onChangeText: (text: string) => void;
}) {
  const input = useRef<TextInputInstance>(null);
  const [initial] = useState(props.value);
  const native = useRef(props.value);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes a pick's cleared words into the uncontrolled native field
  useEffect(() => {
    if (props.value !== "" || native.current === "") return;
    native.current = "";
    input.current?.clear();
  }, [props.value]);
  const field = (
    <TextInput
      ref={input}
      accessibilityLabel={props.label}
      placeholder={props.placeholder}
      defaultValue={initial}
      editable={!props.disabled}
      multiline
      textAlignVertical="top"
      onFocus={props.onFocus}
      onChangeText={(text) => {
        native.current = text;
        props.onChangeText(text);
      }}
      className="min-h-[54px] rounded-2xl border border-input-border bg-input px-3.5 py-3 font-sans text-base text-foreground"
    />
  );
  return props.paste === null ? (
    field
  ) : (
    <Suspense fallback={field}>
      <KinAskPaste {...props.paste}>{field}</KinAskPaste>
    </Suspense>
  );
}

/**
 * An answered question card as one quiet line: who answered, what, and the answers in short. A
 * press opens every question with its answer and files in a sheet, lifting the chat so the line
 * stays in view; outside a chat it opens in place.
 */
export function KinAskAnsweredLine(props: {
  readonly view: KinAskBlocksView;
  readonly title: string;
  /** "You answered: Taxi, Hotel · Yes · 2 files", from `kinAskEnded`. */
  readonly outcome: string;
  readonly environmentId: EnvironmentId;
}) {
  const { reply } = props.view;
  const reveal = use(KinChatRevealContext);
  const line = useRef<ViewInstance>(null);
  const [open, setOpen] = useState<{ readonly back: () => void } | null>(null);
  const split = props.outcome.match(/^(.*? answered)(?:: (.*)|\.)$/);
  const history =
    reply === undefined ? null : (
      <QuestionAnswerHistory
        environmentId={props.environmentId}
        answer={reply}
        questions={kinAskQuestions(props.view).map(kinAskHistoryQuestion)}
      />
    );
  const close = () => {
    open?.back();
    setOpen(null);
  };
  const press = () => {
    if (open !== null) return close();
    if (reveal === null) return setOpen({ back: () => {} });
    const view = line.current;
    if (view === null) return;
    view.measureInWindow((_x, y, _width, height) =>
      setOpen({ back: reveal.underSheet(y + height) }),
    );
  };
  const body = (
    <View className="flex-row items-start gap-2">
      <SymbolView
        name="checkmark"
        size={14}
        tintColorClassName="accent-success-foreground"
        type="monochrome"
      />
      <Text textRole="footnote" numberOfLines={1} className="min-w-0 flex-1 text-foreground-muted">
        {split === null ? (
          props.outcome
        ) : (
          <>
            {`${split[1]} `}
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              {props.title}
            </Text>
            {split[2] === undefined ? "." : `: ${split[2]}`}
          </>
        )}
      </Text>
    </View>
  );
  return (
    <View ref={line} collapsable={false} className="gap-2">
      {history === null ? (
        <View
          accessible
          accessibilityLabel={`${props.title}. ${props.outcome}`}
          className="px-1 py-1"
        >
          {body}
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.title}. ${props.outcome}`}
          accessibilityHint={KIN_ASK_RICH_COPY.answeredHint}
          accessibilityState={{ expanded: open !== null }}
          onPress={press}
          className="min-h-11 justify-center rounded-xl bg-subtle px-3 py-2 active:opacity-70"
        >
          {body}
        </Pressable>
      )}
      {open === null || history === null ? null : reveal === null ? (
        <View className="px-1">{history}</View>
      ) : (
        <Sheet title={props.title} onClose={close}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-3 px-4 pt-2 pb-10"
          >
            <Text textRole="footnote" className="text-foreground-muted">
              {props.outcome}
            </Text>
            {history}
          </ScrollView>
        </Sheet>
      )}
    </View>
  );
}
