import type { EnvironmentId, ServerSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("../../state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: () => ({
    organization: "Example Corp",
    lockedSettings: ["kinNonClaudeAgents"],
  }),
}));

import { render } from "../../../test/render";
import { Switch } from "../../components/ui/switch";
import { KinManagedDetail, kinManagedControlProps, useKinManagedBy } from "./KinManagedSetting";
import { KinSettingsRow } from "./KinSettingsLayout";
import "~/index.css";

function Row(props: { readonly setting: keyof ServerSettings; readonly onSave: () => void }) {
  const managedBy = useKinManagedBy("env-1" as EnvironmentId, props.setting);
  return (
    <KinSettingsRow
      title={props.setting}
      detail={
        <KinManagedDetail managedBy={managedBy} id={`${props.setting}-lock`}>
          What it does.
        </KinManagedDetail>
      }
      control={
        <Switch
          checked={false}
          onCheckedChange={props.onSave}
          aria-label={props.setting}
          {...kinManagedControlProps(managedBy, `${props.setting}-lock`)}
        />
      }
    />
  );
}

describe("an Avalon Flow settings row for a server setting", () => {
  it("shows a setting the policy locks as managed and does not save it", async () => {
    const saveLocked = vi.fn();
    const saveOpen = vi.fn();
    await using _screen = await render(
      <>
        <Row setting="kinNonClaudeAgents" onSave={saveLocked} />
        <Row setting="kinClearUpdatesAfterReply" onSave={saveOpen} />
      </>,
    );
    const locked = page.getByRole("switch", { name: "kinNonClaudeAgents" });
    await expect.element(locked).toBeDisabled();
    await expect.element(locked).toHaveAccessibleDescription("Managed by Example Corp.");
    await userEvent.click(locked, { force: true });
    expect(saveLocked).not.toHaveBeenCalled();
    expect(page.getByText(/Managed by/).elements()).toHaveLength(1);

    await userEvent.click(page.getByRole("switch", { name: "kinClearUpdatesAfterReply" }));
    expect(saveOpen).toHaveBeenCalledOnce();
  });
});
