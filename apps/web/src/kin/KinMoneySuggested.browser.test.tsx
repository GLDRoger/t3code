import type { KinMoneySuggestionView } from "@t3tools/client-runtime/kin/kinMoney";
import { EnvironmentId, KinOrgId, KinRecordKey } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../test/render";
import { kinClient } from "./kinClient";
import { KinMoneySuggested } from "./KinMoneySuggested";

const send = vi.hoisted(() => vi.fn<() => Promise<unknown>>());

vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => send,
}));

const rows = [
  {
    key: KinRecordKey.make("INV-1"),
    rev: 1,
    title: "Tidewater Freight invoice",
    amount: null,
    line: "INV-1 · Invoices · Suggested",
  },
  {
    key: KinRecordKey.make("EXP-1"),
    rev: 1,
    title: "Warehouse supplies",
    amount: null,
    line: "EXP-1 · Expenses · Suggested",
  },
] satisfies ReadonlyArray<KinMoneySuggestionView>;

it("disables both suggestions during a write, refreshes once, and hides actions without permission", async () => {
  const write = Promise.withResolvers<AsyncResult.AsyncResult<void>>();
  send.mockReset();
  send.mockReturnValue(write.promise);
  const allowed = Atom.make(true);
  const registry = AtomRegistry.make();
  using _permission = vi.spyOn(kinClient.workConfirm, "permissionAtom").mockReturnValue(allowed);
  const onChanged = vi.fn();

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <KinMoneySuggested
        environmentId={EnvironmentId.make("env-1")}
        orgId={KinOrgId.make("org-1")}
        rows={rows}
        more={[]}
        onOpenKey={() => {}}
        onOpenList={() => {}}
        onChanged={onChanged}
      />
    </RegistryContext.Provider>,
  );

  const keepFirst = screen.getByRole("button", { name: "Keep: Tidewater Freight invoice" });
  const actions = rows.flatMap(({ title }) => [
    screen.getByRole("button", { name: `Keep: ${title}` }),
    screen.getByRole("button", { name: `Not needed: ${title}` }),
  ]);

  await userEvent.click(keepFirst);
  for (const action of actions) {
    await expect.element(action).toBeDisabled();
  }
  expect(onChanged).toHaveBeenCalledTimes(0);

  write.resolve(AsyncResult.success(undefined));
  for (const action of actions) {
    await expect.element(action).toBeEnabled();
  }
  expect(onChanged).toHaveBeenCalledTimes(1);

  registry.set(allowed, false);
  for (const action of actions) {
    await expect.element(action).not.toBeInTheDocument();
  }
  for (const { title } of rows) {
    await expect.element(page.getByRole("button", { name: new RegExp(`^${title}`) })).toBeVisible();
  }
});
