import { KIN_CLEAR_UPDATES } from "@t3tools/client-runtime/kin/kinLeadPresentation";
import { applyKinClearUpdatesSave } from "@t3tools/client-runtime/kin/kinStreams";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { useEnvironmentServerConfig } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "../../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../../settings/components/SettingsSwitchRow";

/** The host's switch that clears a turn's progress updates once its reply is posted, as on the web. */
export function KinClearUpdatesSection(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  // A teammate's chat-only session holds defaults, not the host's settings, and can't write them.
  const canWrite = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "kinClearUpdatesAfterReply update",
    reportFailure: true,
  });
  if (config === null || !canWrite) return null;
  const policy = config.managedPolicy;
  const managed = isManagedSettingPath(policy, "kinClearUpdatesAfterReply");
  return (
    <SettingsSection title={KIN_CLEAR_UPDATES.section}>
      <SettingsSwitchRow
        icon="text.bubble"
        label={KIN_CLEAR_UPDATES.row}
        subtitle={
          managed
            ? `${KIN_CLEAR_UPDATES.rowDetail}\n${gt`Managed by ${{ organization: policy?.organization }}.`}`
            : KIN_CLEAR_UPDATES.rowDetail
        }
        {...(managed ? { disabled: true } : {})}
        value={config.settings.kinClearUpdatesAfterReply}
        onValueChange={(value) =>
          void applyKinClearUpdatesSave(props.environmentId, value, async () =>
            AsyncResult.isSuccess(
              await updateSettings({
                environmentId: props.environmentId,
                input: { patch: { kinClearUpdatesAfterReply: value } },
              }),
            ),
          )
        }
      />
    </SettingsSection>
  );
}
