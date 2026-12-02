import type { KinAskView } from "@t3tools/client-runtime/kin/kinAskBlocks";
import type { EnvironmentId, KinOrgId, KinWidgetId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Props = { readonly children?: ReactNode } & Record<string, unknown>;

vi.mock("react-native", () => {
  const box = ({ children, accessibilityRole, accessibilityLabel, ref }: Props) => (
    <div
      ref={ref as never}
      role={accessibilityRole as string | undefined}
      aria-label={accessibilityLabel as string | undefined}
    >
      {children}
    </div>
  );
  return {
    Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
    Linking: { openURL: async () => {} },
    View: box,
    ScrollView: box,
    Pressable: ({
      children,
      onPress,
      accessibilityRole,
      accessibilityLabel,
      accessibilityState,
      disabled,
    }: Props) => (
      <div
        role={(accessibilityRole as string | undefined) ?? "button"}
        aria-label={accessibilityLabel as string | undefined}
        aria-checked={(accessibilityState as { checked?: boolean } | undefined)?.checked}
        aria-disabled={disabled === true}
        onClick={disabled === true ? undefined : (onPress as () => void)}
      >
        {children}
      </div>
    ),
  };
});
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: Props) => <span>{children}</span>,
  AppTextInput: (props: Props) => (
    <input
      aria-label={props.accessibilityLabel as string}
      defaultValue={props.defaultValue as string}
      onChange={(event) => (props.onChangeText as (text: string) => void)(event.target.value)}
    />
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: Props) => (
    <button
      type="button"
      aria-label={(props.accessibilityLabel ?? props.label) as string}
      disabled={props.disabled === true || props.loading === true}
      onClick={props.onPress as () => void}
    >
      {props.label as string}
    </button>
  ),
}));
vi.mock("../../../components/ui/Sheet", () => ({
  Sheet: ({ title, children, onClose }: Props) => (
    <section role="dialog" aria-label={title as string}>
      <button type="button" aria-label="Close" onClick={onClose as () => void} />
      {children}
    </section>
  ),
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: ({ markdown }: Props) => <p>{markdown as string}</p>,
}));
vi.mock("../../files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({ nativeTextStyle: {} }),
}));
// No files on these questions: each question's file list reads empty.
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("../../../state/use-composer-drafts", () => ({
  composerDraftsAtom: {},
  clearComposerDraftContent: () => {},
  getComposerDraftSnapshot: () => ({ attachments: [] }),
  scheduleUnusedComposerAttachmentCleanup: () => {},
}));
vi.mock("./KinAskQuestionFiles", () => ({
  KinAskQuestionFiles: () => null,
  KinAskPaste: ({ children }: Props) => children,
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../../../lib/assetImageSource", () => ({ assetImageSource: () => null }));
vi.mock("../../../state/assets", () => ({ useAssetUrl: () => null }));

import { KinChatRevealContext, type KinChatReveal } from "../components/KinChatReveal";
import { KinAskAnsweredLine, KinAskQuestionCard } from "./KinAskQuestionCard";

const ENV = "env-1" as EnvironmentId;
type BlocksView = Extract<KinAskView, { kind: "blocks" }>;

const question = (
  id: string,
  text: string,
  options: ReadonlyArray<Record<string, unknown>>,
  rest: Record<string, unknown> = {},
) => ({
  type: "question",
  id,
  question: text,
  options,
  multiSelect: false,
  required: true,
  allowCustomAnswer: false,
  fallback: text,
  ...rest,
});

const view = (
  questions: ReadonlyArray<ReturnType<typeof question>>,
  change: Partial<BlocksView> = {},
): BlocksView =>
  ({
    kind: "blocks",
    addressedTo: { kind: "owner_level" },
    mayTap: true,
    answeredBy: null,
    told: null,
    show: [],
    ask: questions.map((one) => ({ kind: "question", question: one })),
    buttons: [
      {
        id: "send",
        label: questions.length > 1 ? "Send answers" : "Send answer",
        main: true,
        does: "submit",
        line: null,
        protected: false,
        mayTap: true,
      },
    ],
    status: "Due today",
    question: "The Pune trip on 28 November",
    answerWords: null,
    ...change,
  }) as never;

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const submits: Array<unknown> = [];
  const within = (selector: string, name: string) => {
    const found = [...container.querySelectorAll<HTMLElement>(selector)].find(
      (one) => one.getAttribute("aria-label") === name || one.textContent === name,
    );
    if (found === undefined) throw new Error(`Nothing named ${name}`);
    return found;
  };
  return {
    container,
    submits,
    render: (element: ReactNode) => act(() => root.render(element)),
    card: (asked: BlocksView, draftKey: string) => (
      <KinAskQuestionCard
        view={asked}
        title={asked.question}
        header={null}
        show={null}
        widgetId={"choice:a1" as KinWidgetId}
        orgId={"org-1" as KinOrgId}
        draftKey={draftKey}
        environmentId={ENV}
        pending={null}
        notice={null}
        onDismiss={null}
        dismissing={false}
        onSubmit={(_button, submit) => submits.push(submit)}
      />
    ),
    button: (name: string) => within("button", name) as HTMLButtonElement,
    choice: (name: string) => within("[aria-checked]", name),
    field: (name: string) => within("input", name) as HTMLInputElement,
    tap: (element: HTMLElement) => act(() => element.click()),
    type: (input: HTMLInputElement, text: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          text,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("a choice that needs a reason keeps Send off until the reason is given, and sends it", () => {
  using screen = setup();
  screen.render(
    screen.card(
      view([
        question("q1", "Decline the client?", [
          { label: "Take it", value: "c1" },
          { label: "Decline", value: "c2", reason: true },
        ]),
      ]),
      "reason",
    ),
  );

  screen.tap(screen.choice("Decline"));
  expect(screen.button("Send answer").disabled).toBe(true);
  expect(screen.container.textContent).toContain("Give a reason for your choice.");

  screen.type(screen.field("Why this one?"), "Their terms changed.");
  expect(screen.button("Send answer").disabled).toBe(false);
  screen.tap(screen.button("Send answer"));
  expect(screen.submits).toEqual([
    {
      button: "send",
      answers: { q1: "c2" },
      reasons: { q1: "Their terms changed." },
    },
  ]);
});

it("None of these is ticked at rest; a tick clears it, and None clears the ticks", () => {
  using screen = setup();
  screen.render(
    screen.card(
      view([
        question(
          "q1",
          "Which of these can move to next week?",
          [
            { label: "Edit the launch video", value: "c1" },
            { label: "Prep the Juniper call", value: "c2" },
            { label: "Brand audit", value: "c3" },
            { label: "Q1 hiring post", value: "c4" },
            { label: "Office move", value: "c5" },
            { label: "Tax filing", value: "c6" },
          ],
          { multiSelect: true, required: false },
        ),
      ]),
      "none",
    ),
  );
  const none = () => screen.choice("None of these").getAttribute("aria-checked");

  // Past four, the rest fold behind "2 more".
  expect(screen.button("2 more")).toBeDefined();
  expect(none()).toBe("true");
  expect(screen.button("Send: none of these").disabled).toBe(false);

  screen.tap(screen.choice("Brand audit"));
  screen.tap(screen.choice("Q1 hiring post"));
  expect(none()).toBe("false");
  expect(screen.button("Send 2 picked").disabled).toBe(false);

  screen.tap(screen.choice("None of these"));
  expect(none()).toBe("true");
  expect(screen.choice("Brand audit").getAttribute("aria-checked")).toBe("false");
  screen.tap(screen.button("Send: none of these"));
  expect(screen.submits).toEqual([{ button: "send", answers: { q1: [] } }]);
});

it("a three-question card steps through with Next and sends every answer in one submit", () => {
  using screen = setup();
  screen.render(
    screen.card(
      view([
        question(
          "q1",
          "Which payments were work?",
          [
            { label: "Taxi, ₹1,840", value: "c1" },
            { label: "Hotel, ₹8,000", value: "c2" },
          ],
          { multiSelect: true, required: false },
        ),
        question("q2", "Bill it to Juniper?", [
          { label: "Yes, on December's invoice", value: "c1" },
          { label: "No", value: "c2" },
        ]),
        question("q3", "Anything Finance should know?", [], {
          required: false,
          allowCustomAnswer: true,
        }),
      ]),
      "steps",
    ),
  );

  expect(screen.container.textContent).toContain("1 of 3");
  screen.tap(screen.choice("Taxi, ₹1,840"));
  screen.tap(screen.button("Next"));
  expect(screen.container.textContent).toContain("2 of 3");
  expect(screen.button("Next").disabled).toBe(true);
  screen.tap(screen.choice("Yes, on December's invoice"));
  screen.tap(screen.button("Next"));

  // The answered questions fold above, each with Change; the optional one says so.
  expect(screen.button("Change your answer to Which payments were work?")).toBeDefined();
  expect(screen.container.textContent).toContain("Optional");
  screen.type(screen.field("Anything Finance should know?"), "Hotel is one night.");
  screen.tap(screen.button("Send answers"));

  expect(screen.submits).toEqual([
    {
      button: "send",
      answers: { q1: ["c1"], q2: "c1", q3: "Hotel is one night." },
    },
  ]);
});

const answered = view(
  [
    question("q1", "Which payments were work?", [
      { label: "Taxi", value: "c1" },
      { label: "Hotel", value: "c2" },
    ]),
  ],
  {
    reply: {
      requestId: "ask-1",
      answers: { q1: "c1" },
      questionTextById: { q1: "Which payments were work?" },
      attachmentsByQuestionId: {},
    },
  } as never,
);

it("the answered line opens every answer in a sheet, lifting the chat, and lowers it on close", () => {
  using screen = setup();
  const lifts: Array<number> = [];
  const lowered: Array<true> = [];
  const reveal: KinChatReveal = {
    underSheet: (bottom) => {
      lifts.push(bottom);
      return () => lowered.push(true);
    },
    aboveKeyboard: () => {},
  };
  screen.render(
    <KinChatRevealContext value={reveal}>
      <KinAskAnsweredLine
        view={answered}
        title="The Pune trip"
        outcome="You answered: Taxi"
        environmentId={ENV}
      />
    </KinChatRevealContext>,
  );
  expect(screen.container.querySelector('[role="dialog"]')).toBeNull();

  const line = screen.container.querySelector<HTMLElement>(
    '[aria-label="The Pune trip. You answered: Taxi"]',
  )!;
  // jsdom has no layout: the line says where it sits, as a native view does.
  Object.assign(line.parentElement!, {
    measureInWindow: (done: (x: number, y: number, width: number, height: number) => void) =>
      done(0, 700, 390, 44),
  });
  screen.tap(line);
  expect(lifts).toEqual([744]);

  const sheet = screen.container.querySelector('[role="dialog"]');
  expect(sheet?.getAttribute("aria-label")).toBe("The Pune trip");
  expect(sheet?.textContent).toContain("Which payments were work?");
  expect(sheet?.textContent).toContain("Taxi");

  screen.tap(screen.button("Close"));
  expect(screen.container.querySelector('[role="dialog"]')).toBeNull();
  expect(lowered).toEqual([true]);
});
