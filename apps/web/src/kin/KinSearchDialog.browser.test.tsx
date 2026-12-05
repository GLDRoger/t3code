import { EnvironmentId, KinOrgId, KinRecordId, KinRecordKey } from "@t3tools/contracts";
import type { KinSearchHitView, KinSearchState } from "@t3tools/client-runtime/kin/kinDocs";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ search: null as unknown }));

vi.mock(import("./useKinDocs"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinSearch: (() => ({
    state: state.search,
    search: { setText: () => {}, setClosed: () => {}, retry: () => {} },
  })) as never,
}));
vi.mock(import("./useKinShell"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinShell: (() => null) as never,
}));
vi.mock(import("./useKinOwnerLevel"), async (importOriginal) => {
  const { KIN_SCOPE_ALL } = await import("@t3tools/client-runtime/kin/kinViewerScope");
  return { ...(await importOriginal()), useKinViewerScope: (() => KIN_SCOPE_ALL) as never };
});

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinSearchDialog } from "./KinSearchDialog";

const at = "2026-11-18T10:00:00.000Z";

function setup(search: Partial<KinSearchState>) {
  state.search = {
    text: "",
    closed: false,
    hits: null,
    answered: "",
    loading: false,
    failed: null,
    ...search,
  } satisfies KinSearchState;
}

const dialog = (onOpen: (hit: KinSearchHitView) => void = () => {}) => (
  <AppAtomRegistryProvider>
    <KinSearchDialog
      environmentId={EnvironmentId.make("env-1")}
      orgId={KinOrgId.make("org-1")}
      onOpen={onOpen}
      onClose={() => {}}
    />
  </AppAtomRegistryProvider>
);

describe("KinSearchDialog", () => {
  it("says before anything is typed that an identifier finds a record", async () => {
    setup({});
    await using screen = await render(dialog());
    await expect
      .element(screen.getByText(/by any words in them or an identifier like W-12\.$/))
      .toBeVisible();
  });

  it("shows each result's identifier beside its kind and state", async () => {
    setup({
      text: "w12",
      answered: "w12",
      hits: [
        {
          recordId: KinRecordId.make("r-w12"),
          key: KinRecordKey.make("W-12"),
          kind: "work",
          title: "Fix the tins",
          snippet: "Fix the tins",
          sensitive: false,
          closed: true,
          updatedAt: at,
        },
      ],
    });
    await using _screen = await render(dialog());
    const row = page.getByRole("button", { name: "Task: Fix the tins. W-12. Closed" });
    await expect.element(row).toBeVisible();
    await expect.element(row.getByText("Task · W-12", { exact: true })).toBeVisible();
  });

  it("opens the first result on Enter, and the one the arrows reach on Enter there", async () => {
    const hit = (key: string, title: string) => ({
      recordId: KinRecordId.make(`r-${key}`),
      key: KinRecordKey.make(key),
      kind: "work" as const,
      title,
      snippet: title,
      sensitive: false,
      closed: false,
      updatedAt: at,
    });
    setup({
      text: "sms",
      answered: "sms",
      hits: [hit("W-5", "SMS reminder integration"), hit("W-6", "SMS opt-out")],
    });
    const onOpen = vi.fn();
    await using screen = await render(dialog(onOpen));
    await userEvent.click(screen.getByRole("searchbox"));
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowDown}{Enter}");
    expect(onOpen.mock.calls.map(([opened]) => opened.identifier)).toEqual(["W-5", "W-6", "W-5"]);

    // A letter typed on a result goes into the box instead of being lost, and Space opens nothing.
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("x ");
    await expect.element(screen.getByRole("searchbox")).toHaveFocus();
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it("opens nothing on Enter while the results still answer the words before", async () => {
    setup({
      text: "booking app",
      answered: "sms",
      hits: [
        {
          recordId: KinRecordId.make("r-W-5"),
          key: KinRecordKey.make("W-5"),
          kind: "work",
          title: "SMS reminder integration",
          snippet: "SMS reminder integration",
          sensitive: false,
          closed: false,
          updatedAt: at,
        },
      ],
    });
    const onOpen = vi.fn();
    await using screen = await render(dialog(onOpen));
    await userEvent.click(screen.getByRole("searchbox"));
    await userEvent.keyboard("{Enter}");
    expect(onOpen).not.toHaveBeenCalled();
  });
});
