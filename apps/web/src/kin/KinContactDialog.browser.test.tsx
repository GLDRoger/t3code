import {
  EnvironmentId,
  type KinContact,
  KinOrgId,
  KinRecordId,
  KinRecordKey,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("./KinMarketing"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinMarketing: (() => ({ tags: [] })) as never,
}));

import { KIN_WORK_OFFLINE_CHANGE } from "@t3tools/client-runtime/kin/kinWorkChanges";
import { KIN_WORK_FORM_COPY } from "@t3tools/client-runtime/kin/kinWorkForms";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinContactDialog } from "./KinWorkForms";

const COPY = KIN_WORK_FORM_COPY.contact;

const stored: KinContact = {
  recordId: KinRecordId.make("rec-ct-8"),
  key: KinRecordKey.make("CT-8"),
  party: {
    recordId: KinRecordId.make("rec-c-1"),
    key: KinRecordKey.make("C-1"),
    title: "Lumen Grove Clinics",
  },
  name: "Rhea",
  role: null,
  email: "rhea;ops@team.example",
  phone: null,
  emails: ["rhea;ops@team.example"],
  phones: [],
  notes: "",
  active: true,
  sensitive: false,
  sensitiveFields: [],
  rev: 2,
  updatedAt: "2026-12-01T09:00:00.000Z",
};

const dialog = (editing: KinContact | null) => (
  <AppAtomRegistryProvider>
    <KinContactDialog
      environmentId={EnvironmentId.make("env-1")}
      orgId={KinOrgId.make("ambermill")}
      party={{ key: KinRecordKey.make("C-1"), title: "Lumen Grove Clinics" }}
      editing={editing}
      owner={false}
      onSaved={() => {}}
      onClose={() => {}}
    />
  </AppAtomRegistryProvider>
);

describe("a contact's email on the web form", () => {
  it("refuses with the app's sentence, keeps the text, and clears once corrected", async () => {
    await page.viewport(390, 600);
    await using _screen = await render(dialog(null), { router: "/kin/work" });
    await userEvent.fill(page.getByRole("textbox", { name: COPY.name }), "Rhea");
    const email = page.getByRole("textbox", { name: COPY.email, exact: true });
    await userEvent.fill(email, "rhea, meera@team.example");
    await userEvent.click(page.getByRole("button", { name: COPY.add }));
    await expect
      .element(page.getByText(`Enter an email like name@example.com. ${COPY.secondEmail}`))
      .toBeInViewport({ ratio: 1 });
    await expect.element(email).toHaveValue("rhea, meera@team.example");
    await userEvent.fill(email, "rhea@team.example");
    await expect
      .element(page.getByText(COPY.secondEmail, { exact: false }))
      .not.toBeInTheDocument();
  });

  it("saves a name change on a contact whose stored email the rule refuses", async () => {
    await using _screen = await render(dialog(stored), { router: "/kin/work" });
    await userEvent.fill(page.getByRole("textbox", { name: COPY.name }), "Rhea from ops");
    await userEvent.click(page.getByRole("button", { name: KIN_WORK_FORM_COPY.save }));
    // No host in the test: reaching the send, not the browser's or the form's check, is the save.
    await expect.element(page.getByText(KIN_WORK_OFFLINE_CHANGE)).toBeVisible();
  });
});
