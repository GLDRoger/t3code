import { isManagedSettingPath, type EnvironmentId, type ServerSettings } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useManagedPolicy } from "../../state/managedPolicy";

/** The organization whose policy locks `key` on this host, read as T3's settings rows read it. */
export function useKinManagedBy(environmentId: EnvironmentId, key: keyof ServerSettings) {
  const policy = useManagedPolicy(environmentId);
  return isManagedSettingPath(policy, key) ? policy?.organization : undefined;
}

/** T3's lock words for a setting an administrator's policy holds. */
function useKinManagedWords(managedBy: string | undefined) {
  const gt = useGT();
  return managedBy === undefined ? undefined : gt`Managed by ${{ organization: managedBy }}.`;
}

/** A locked setting's control as T3's settings rows draw it: dimmed, inert, its reason on hover or focus. */
export function KinManagedControl(props: {
  readonly managedBy: string | undefined;
  readonly children: ReactNode;
}) {
  const words = useKinManagedWords(props.managedBy);
  if (words === undefined) return props.children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="flex items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={words}
    >
      <div inert className="flex items-center gap-2 opacity-50">
        {props.children}
      </div>
    </SharedTooltipTrigger>
  );
}

/** A locked row's second line: what it had, then T3's lock words on a line of their own, so touch and narrow screens read the reason. */
export function KinManagedDetail(props: {
  readonly managedBy: string | undefined;
  readonly children: ReactNode;
}) {
  const words = useKinManagedWords(props.managedBy);
  if (words === undefined) return props.children;
  return (
    <>
      {props.children}
      <span className="block">{words}</span>
    </>
  );
}
