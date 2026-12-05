import {
  EnvironmentId,
  KinChatError,
  KinOrgId,
  KinPersonId,
  type KinFileItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  items: [] as Array<unknown>,
  calls: [] as Array<{ readonly name: string; readonly input: unknown }>,
  answer: (_name: string, _input: unknown): unknown => null,
}));

vi.mock(import("./useKinFiles"), async () => {
  const Effect = await import("effect/Effect");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Schema = await import("effect/Schema");
  const { KinChatError: Refusal } = await import("@t3tools/contracts");
  const isRefusal = Schema.is(Refusal);
  const command = (name: string) => ({
    label: name,
    run: (_registry: unknown, target: { readonly input: unknown }) =>
      Effect.suspend(() => {
        state.calls.push({ name, input: target.input });
        const answer = state.answer(name, target.input);
        if (answer instanceof Promise) return Effect.promise(() => answer);
        return isRefusal(answer) ? Effect.fail(answer) : Effect.succeed(answer);
      }),
    permissionAtom: () => Atom.make(true),
  });
  const listed = Atom.make(() =>
    AsyncResult.success({
      folder: {
        id: "F-1",
        kind: "folder",
        name: "Spring campaign",
        parentId: "F-0",
        audience: "team",
        changedAt: "2026-12-05T10:00:00.000Z",
        changedBy: { _tag: "system" },
      },
      path: [{ id: "F-0", name: "" }],
      items: state.items,
    }),
  );
  const commands = ["get", "search", "makeFolder", "upload", "move", "copy", "rename", "trash"];
  return {
    kinFiles: {
      list: () => listed,
      ...Object.fromEntries(
        [...commands, "restore", "emptyTrash", "undo"].map((name) => [name, command(name)]),
      ),
    } as never,
    useKinFilesOn: () => "on" as const,
    uploadKinFile: (async () => {
      throw new Error("not in this test");
    }) as never,
  };
});

vi.mock(import("./useKinWork"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinWorkDirectory: (() => ({
    names: { people: new Map([["p-maya", "Maya Rossi"]]), agents: new Map(), me: null },
  })) as never,
}));

import "~/index.css";
import { render } from "../../test/render";
import { ToastProvider } from "../components/ui/toast";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinFilesPage } from "./KinFilesPage";

const file = (id: string, name: string): KinFileItem => ({
  id,
  kind: "file",
  name,
  parentId: "F-1",
  audience: "team",
  bytes: 46,
  mimeType: "text/plain",
  changedAt: "2026-12-05T10:00:00.000Z",
  changedBy: { _tag: "person", personId: KinPersonId.make("p-maya") },
});

function setup(answer: (name: string, input: unknown) => unknown) {
  state.items = [file("F-2", "Brief.txt"), file("F-3", "Plan.md")];
  state.calls = [];
  state.answer = answer;
}

const filesPage = () => (
  <AppAtomRegistryProvider>
    <ToastProvider>
      <KinFilesPage
        environmentId={EnvironmentId.make("env-1")}
        orgId={KinOrgId.make("org-1")}
        folderId={"F-1"}
        trash={false}
        onOpenFolder={() => {}}
        onOpenTrash={() => {}}
        onOpenDoc={() => {}}
      />
    </ToastProvider>
  </AppAtomRegistryProvider>
);

describe("Files, rename", () => {
  it("says a clash before asking, the host's refusal in its words, then offers Undo", async () => {
    setup((name, input) => {
      if (name === "undo") return { _tag: "changed", batchId: "b-2", items: [] };
      const wanted = (input as { readonly name: string }).name;
      if (wanted.includes("/"))
        return new KinChatError({ reason: "invalid_state", message: "A name can't hold / or \\." });
      return { _tag: "changed", batchId: "b-1", items: [file("F-2", wanted)] };
    });
    await using _screen = await render(filesPage());
    await userEvent.click(page.getByRole("button", { name: "More actions for Brief.txt" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Rename" }));
    const field = page.getByRole("textbox", { name: "Name" });

    await userEvent.fill(field, "Plan.md");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText("There's already something called Plan.md in this folder."))
      .toBeVisible();
    expect(state.calls).toEqual([]);

    await userEvent.fill(field, "Brief/final.txt");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("A name can't hold / or \\.")).toBeVisible();

    await userEvent.fill(field, "Final brief.txt");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Renamed to Final brief.txt")).toBeVisible();
    await expect.element(field).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Undo" }));
    await expect.element(page.getByText("Undone")).toBeVisible();
    expect(state.calls.map((call) => call.name)).toEqual(["rename", "rename", "undo"]);
    expect(state.calls.at(-1)?.input).toEqual({ orgId: "org-1", batchId: "b-1" });
  });
});

describe("Files, search", () => {
  it("keeps the newest search's results when an older one answers last", async () => {
    let answerOlder = (_value: unknown) => {};
    const older = new Promise((resolve) => {
      answerOlder = resolve;
    });
    const hitsFor = (name: string) => ({ hits: [{ item: file("F-9", name), path: [] }] });
    setup((name, input) => {
      if (name !== "search") return null;
      return (input as { readonly query: string }).query === "Brief" ? older : hitsFor("Plan.md");
    });
    await using _screen = await render(filesPage());
    const field = page.getByRole("searchbox", { name: "Search files by name" });

    await userEvent.fill(field, "Brief");
    await expect.poll(() => state.calls.length).toBe(1);
    await userEvent.fill(field, "Plan");
    await expect.element(page.getByText("Plan.md")).toBeVisible();
    answerOlder(hitsFor("Brief.txt"));
    await older;

    await userEvent.click(page.getByRole("button", { name: "More actions for Plan.md" }));
    await expect.element(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    expect(state.calls.map((call) => call.input)).toEqual([
      { orgId: "org-1", query: "Brief", limit: 50 },
      { orgId: "org-1", query: "Plan", limit: 50 },
    ]);
  });
});
