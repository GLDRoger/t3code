import {
  EnvironmentId,
  KinOrgId,
  KinPersonId,
  type KinWidget,
  type KinWidgetsActInput,
} from "@t3tools/contracts";
import { kinAskDraftEnded, kinAskDraftKey } from "@t3tools/client-runtime/kin/kinAskBlocks";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinCard } from "./KinCards";

const POSTED = Date.parse("2026-11-19T09:00:00.000Z");
const state = vi.hoisted(() => ({
  /** Each tap on a card, as posted. */
  acted: [] as Array<KinWidgetsActInput>,
}));

vi.mock(import("~/state/use-atom-command"), async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: (() => async (value: { readonly input: KinWidgetsActInput }) => {
      state.acted.push(value.input);
      return AsyncResult.success({});
    }) as never,
  };
});
vi.mock(import("./kinClient"), async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const people = Atom.make(AsyncResult.success({ people: [] }));
  const command = (label: string) => ({ label, permissionAtom: () => allowed });
  return {
    markKinHostKnown: () => {},
    kinClient: {
      widgetAction: command("kin:widget:act"),
      connectionSetSendFrom: command("kin:connection:setSendFrom"),
      connectionSendEdited: command("kin:connection:sendEdited"),
      connectionSaveEdited: command("kin:connection:saveEdited"),
      send: command("kin:send"),
      people: () => people,
    },
    refreshKinAgents: () => {},
    refreshKinHost: () => {},
    retryKinAccess: () => {},
    kinReads: {},
  } as never;
});
vi.mock(import("../connection/catalog"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: { catalogValueAtom: Atom.make({ isReady: false, entries: new Map() }) },
  } as never;
});
vi.mock(import("./useKinOwnerLevel"), () => ({ useKinOwnerLevelKnown: () => true }) as never);
vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
}));
vi.mock(import("./useKinClock"), () => ({ useNowMinuteMs: () => POSTED + 60_000 }) as never);

const RHEA = KinPersonId.make("rhea");
const ENV = EnvironmentId.make("env-1");
const CARDS = ["choice:why", "choice:move", "choice:trip", "choice:keys"];

function setup() {
  state.acted.length = 0;
  for (const card of CARDS) kinAskDraftEnded(kinAskDraftKey(ENV, "org-1", RHEA, card));
}

const question = (block: Record<string, unknown>) => ({
  type: "question",
  multiSelect: false,
  required: true,
  allowCustomAnswer: false,
  fallback: String(block.question),
  ...block,
});
const options = (...labels: ReadonlyArray<string>) =>
  labels.map((label, index) => ({ label, value: `c${index + 1}` }));

// Finance asks Rhea about an invented trip's payments; the names and figures are made up.
const card = (
  widgetId: string,
  title: string,
  ask: ReadonlyArray<unknown>,
  change: { readonly state?: Record<string, unknown>; readonly closedAt?: string } = {},
): KinWidget =>
  ({
    orgId: KinOrgId.make("org-1"),
    chatId: "finance-rhea",
    widgetId,
    messageId: widgetId,
    widgetClass: "native",
    type: "choice",
    revision: 1,
    state: {
      question: title,
      detail: null,
      options: [
        { optionId: "send", label: "Send answers" },
        { optionId: "words", label: "Reply in words" },
      ],
      untilAnswered: true,
      askId: widgetId,
      addressedTo: { kind: "person", personId: "rhea" },
      blocks: {
        v: 2,
        show: [],
        ask,
        buttons: [
          {
            id: "send",
            label: ask.length > 1 ? "Send answers" : "Send answer",
            main: true,
            does: "submit",
          },
        ],
        status: { text: "Due Fri 4 Dec" },
      },
      answer: null,
      ...change.state,
    },
    source: null,
    feed: null,
    awaiting: [RHEA],
    pinnedAt: null,
    closedAt: change.closedAt ?? null,
    updatedAt: "2026-11-19T09:00:00.000Z",
  }) as never;

const view = (widget: KinWidget) => (
  <AppAtomRegistryProvider>
    <button type="button">Outside</button>
    <KinCard
      widget={widget}
      environmentId={ENV}
      orgId="org-1"
      viewerPersonId={RHEA}
      heldFor={null}
    />
  </AppAtomRegistryProvider>
);

const decline = card("choice:why", "Take the Juniper retainer?", [
  question({
    id: "q1",
    question: "Take the Juniper retainer?",
    options: [
      { label: "Take it", value: "c1", description: "Starts on Monday." },
      { label: "Decline", value: "c2", description: "They hear from you today.", reason: true },
    ],
  }),
]);
const MOVE = question({
  id: "q1",
  question: "Which of these can move to next week?",
  multiSelect: true,
  required: false,
  options: options("Edit the launch video", "Prep the Juniper call", "Brand audit"),
});
const move = card("choice:move", "Which of these can move to next week?", [MOVE]);
const TRIP = [
  question({
    id: "q1",
    question: "Which payments were work?",
    multiSelect: true,
    required: false,
    options: options("Taxi, ₹1,840", "Hotel, ₹8,000"),
  }),
  question({ id: "q2", question: "Bill it to Juniper?", options: options("Yes", "No") }),
  question({
    id: "q3",
    question: "Anything Finance should know",
    required: false,
    allowCustomAnswer: true,
    options: [],
  }),
];
const trip = card("choice:trip", "The Pune trip on 28 November", TRIP);
const pressed = (name: string) => page.getByRole("button", { name, exact: true });

describe("a card that asks questions", () => {
  it("holds Send until a choice that needs a reason has one, and sends the reason with it", async () => {
    setup();
    await using _screen = await render(view(decline));
    const send = page.getByRole("button", { name: "Send answer" });
    await expect.element(send).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: /^Decline/ }));
    await expect.element(page.getByText("Give a reason for your choice.")).toBeVisible();
    await expect.element(send).toBeDisabled();
    const reason = page.getByLabelText("Why this one?");
    await userEvent.type(reason, "Too small{Enter}");
    // Enter in the reason is a new line, never a send.
    expect(state.acted).toEqual([]);
    await expect.element(send).toBeEnabled();
    await userEvent.click(send);
    expect(state.acted).toMatchObject([
      {
        widgetId: "choice:why",
        actionId: "submit",
        value: { button: "send", answers: { q1: "c2" }, reasons: { q1: "Too small" } },
      },
    ]);
  });

  it("shows None ticked while nothing is; a tick clears None and None clears the ticks", async () => {
    setup();
    await using _screen = await render(view(move));
    const none = pressed("None of these 0");
    await expect.element(none).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(page.getByRole("button", { name: /^Brand audit/ }));
    await expect.element(none).toHaveAttribute("aria-pressed", "false");
    await expect.element(page.getByRole("button", { name: "Send 1 picked" })).toBeVisible();
    await userEvent.click(none);
    await expect
      .element(page.getByRole("button", { name: /^Brand audit/ }))
      .toHaveAttribute("aria-pressed", "false");
    await userEvent.click(page.getByRole("button", { name: "Send: none of these" }));
    expect(state.acted).toMatchObject([{ value: { button: "send", answers: { q1: [] } } }]);
  });

  it("takes digit keys only while focus is inside the card", async () => {
    setup();
    await using _screen = await render(view(card("choice:keys", "Which can move?", [MOVE])));
    const second = page.getByRole("button", { name: /^Prep the Juniper call/ });
    page.getByRole("button", { name: "Outside" }).element().focus();
    await userEvent.keyboard("2");
    await expect.element(second).toHaveAttribute("aria-pressed", "false");
    page
      .getByRole("button", { name: /^Edit the launch video/ })
      .element()
      .focus();
    await userEvent.keyboard("2");
    await expect.element(second).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("0");
    await expect.element(second).toHaveAttribute("aria-pressed", "false");
    await expect.element(pressed("None of these 0")).toHaveAttribute("aria-pressed", "true");
  });

  it("steps through three questions, folds the answered ones, and sends every answer at once", async () => {
    setup();
    await using _screen = await render(view(trip));
    await expect.element(page.getByText("1 of 3")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: /^Taxi/ }));
    await userEvent.click(page.getByRole("button", { name: "Next" }));
    const next = page.getByRole("button", { name: "Next" });
    await expect.element(next).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: /^Yes/ }));
    await userEvent.click(next);
    await expect.element(page.getByText("3 of 3")).toBeVisible();
    await expect.element(page.getByText("Optional")).toBeVisible();
    await expect.element(page.getByText("Taxi, ₹1,840", { exact: true })).toBeVisible();
    await userEvent.type(page.getByLabelText("Anything Finance should know"), "One night");
    // Change goes back to the question with its pick kept; Next returns with the words kept.
    await userEvent.click(
      page.getByRole("button", { name: "Change your answer to Which payments were work?" }),
    );
    await expect
      .element(page.getByRole("button", { name: /^Taxi/ }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.click(page.getByRole("button", { name: "Next" }));
    await userEvent.click(page.getByRole("button", { name: "Next" }));
    await expect
      .element(page.getByLabelText("Anything Finance should know"))
      .toHaveValue("One night");
    await userEvent.click(page.getByRole("button", { name: "Send answers" }));
    expect(state.acted).toMatchObject([
      {
        widgetId: "choice:trip",
        actionId: "submit",
        value: { button: "send", answers: { q1: ["c1"], q2: "c1", q3: "One night" } },
      },
    ]);
  });

  it("says the answers weren't sent when the ask ends under a draft", async () => {
    setup();
    await using screen = await render(view(trip));
    await userEvent.click(page.getByRole("button", { name: /^Taxi/ }));
    await screen.rerender(
      view(
        card("choice:trip", "The Pune trip on 28 November", TRIP, {
          closedAt: "2026-11-19T09:00:30.000Z",
        }),
      ),
    );
    await expect.element(page.getByText("Your answers weren't sent.")).toBeVisible();
  });

  it("an answered card is one quiet line that opens every answer in place", async () => {
    setup();
    const answered = card("choice:trip", "The Pune trip on 28 November", TRIP, {
      closedAt: "2026-11-19T09:00:30.000Z",
      state: {
        answer: {
          optionId: "send",
          personId: "rhea",
          via: "tap",
          emoji: null,
          answeredAt: "2026-11-19T09:00:30.000Z",
        },
        decidedBy: { personId: "rhea", name: "Rhea Kapoor" },
        blocks: {
          v: 2,
          show: [],
          ask: TRIP,
          buttons: [{ id: "send", label: "Send answers", main: true, does: "submit" }],
          reply: {
            requestId: "choice:trip",
            questionTextById: {
              q1: "Which payments were work?",
              q2: "Bill it to Juniper?",
              q3: "Anything Finance should know",
            },
            answers: { q1: ["c1", "c2"], q2: "c1", q3: "One night" },
            attachmentsByQuestionId: {},
          },
        },
      },
    });
    await using _screen = await render(view(answered));
    const line = page.getByRole("button", { name: /^You answered The Pune trip/ });
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    expect(line.element().textContent).toBe(
      "You answered The Pune trip on 28 November: Taxi, ₹1,840, Hotel, ₹8,000 · Yes · One night",
    );
    await expect.element(page.getByText("Bill it to Juniper?")).not.toBeInTheDocument();
    await userEvent.click(line);
    await expect.element(line).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Bill it to Juniper?")).toBeVisible();
    await expect.element(page.getByText("One night", { exact: true })).toBeVisible();
  });
});
