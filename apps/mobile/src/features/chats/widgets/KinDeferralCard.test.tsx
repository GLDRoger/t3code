import { kinReminderCardView } from "@t3tools/client-runtime/kin/kinCardPresentation";
import type { EnvironmentId, KinWidget } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type Props = { readonly children?: ReactNode } & Record<string, unknown>;

vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  View: ({ children }: Props) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../state/kinClient", () => ({
  kinClient: { widgetAction: { permissionAtom: () => ({}) } },
}));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => async () => ({}) }));
vi.mock("../../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../../lib/uuid", () => ({ uuidv4: () => "tap-1" }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children, numberOfLines }: Props) => (
    <p data-lines={numberOfLines === undefined ? "all" : String(numberOfLines)}>{children}</p>
  ),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: Props) => (
    <button
      type="button"
      data-tone={props.tone as string}
      aria-label={props.accessibilityLabel as string}
    >
      {props.label as string}
    </button>
  ),
}));

import { KinDeferralCard } from "./KinDeferralCard";

const LONG_TITLE =
  "Ask the owner if the caching and maintainability work is done, so the six open pull requests can get the merge check before Friday";

const reminder = (state: Record<string, unknown>, closedAt: string | null = null) =>
  kinReminderCardView(
    {
      orgId: "org-1",
      chatId: "chat-1",
      widgetId: "reminder:org-1:r-1",
      messageId: "m-1",
      widgetClass: "native",
      type: "reminder",
      revision: 1,
      state: { itemId: "r-1", title: LONG_TITLE, dueAt: "2026-12-01T12:30:00.000Z", ...state },
      source: null,
      feed: null,
      awaiting: [],
      pinnedAt: null,
      closedAt,
      updatedAt: "2026-12-01T12:30:00.000Z",
    } as unknown as KinWidget,
    "Asia/Kolkata",
  )!;

function render(element: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));
  return {
    container,
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("an open reminder shows its whole title and its taps as a grid, Change quiet under it", () => {
  using screen = render(
    <KinDeferralCard
      deferral={reminder({ status: "due" })}
      environmentId={"env-1" as EnvironmentId}
    />,
  );
  const title = [...screen.container.querySelectorAll("p")].find(
    (one) => one.textContent === LONG_TITLE,
  );
  expect(title?.dataset.lines).toBe("all");
  const buttons = [...screen.container.querySelectorAll("button")];
  expect(buttons.map((one) => one.textContent)).toEqual([
    "Done",
    "Snooze 10 min",
    "Snooze 1 hour",
    expect.stringMatching(/^Tomorrow 9( AM|:00)$/),
    "Change",
  ]);
  expect(buttons.map((one) => one.dataset.tone)).toEqual([
    "outline",
    "outline",
    "outline",
    "outline",
    "text",
  ]);
});

it("a done reminder folds its title at a word, with an ellipsis", () => {
  using screen = render(
    <KinDeferralCard
      deferral={reminder({ status: "done" })}
      environmentId={"env-1" as EnvironmentId}
    />,
  );
  const folded = [...screen.container.querySelectorAll("p")]
    .map((one) => one.textContent ?? "")
    .find((text) => text.startsWith("Ask the owner"));
  expect(folded).toMatch(/ [a-z]+…$/);
  expect(LONG_TITLE.startsWith(folded!.slice(0, -1))).toBe(true);
  expect(LONG_TITLE.charAt(folded!.length - 1)).toBe(" ");
});
