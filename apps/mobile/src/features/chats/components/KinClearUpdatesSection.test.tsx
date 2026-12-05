import { KIN_CLEAR_UPDATES } from "@t3tools/client-runtime/kin/kinLeadPresentation";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: { config: null as unknown, row: {} as Record<string, unknown> },
}));

vi.mock("../../../state/entities", () => ({ useEnvironmentServerConfig: () => mocks.config }));
vi.mock("../../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../settings/components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../settings/components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: (props: Record<string, unknown>) => {
    mocks.row = props;
    return null;
  },
}));

import { KinClearUpdatesSection } from "./KinClearUpdatesSection";

const environmentId = EnvironmentId.make("local");
const config = (managedPolicy?: unknown) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, kinClearUpdatesAfterReply: true },
  ...(managedPolicy === undefined ? {} : { managedPolicy }),
});

const render = () => {
  renderToStaticMarkup(<KinClearUpdatesSection environmentId={environmentId} />);
  const { onValueChange: _save, ...shown } = mocks.row;
  return shown;
};

describe("KinClearUpdatesSection", () => {
  it("locks the switch and says who manages it; an unlocked host keeps today's row", () => {
    mocks.config = config({
      organization: "Tidewater Freight",
      lockedSettings: ["kinClearUpdatesAfterReply"],
    });
    expect(render()).toEqual({
      icon: "text.bubble",
      label: KIN_CLEAR_UPDATES.row,
      subtitle: `${KIN_CLEAR_UPDATES.rowDetail}\nManaged by Tidewater Freight.`,
      disabled: true,
      value: true,
    });

    mocks.config = config();
    expect(render()).toEqual({
      icon: "text.bubble",
      label: KIN_CLEAR_UPDATES.row,
      subtitle: KIN_CLEAR_UPDATES.rowDetail,
      value: true,
    });
  });
});
