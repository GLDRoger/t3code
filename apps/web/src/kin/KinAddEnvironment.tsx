import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T } from "gt-react";
import type { ReactElement } from "react";

import { DialogTrigger } from "../components/ui/dialog";
import { kinWebAcceptsPastedJoinLinks } from "./kinWebOnly";
import { chooseKinHost } from "./useKinHost";

export type TriggerElement = ReactElement;

/**
 * Spread last on T3's tooltip trigger: puts `trigger`, such as Kin's "Connect a server" button, in
 * place of the default one, without the default one's tooltip.
 */
export function triggerInPlace(trigger: TriggerElement | undefined) {
  return trigger ? { render: <DialogTrigger render={trigger} />, disabled: true } : {};
}

/** Under Add environment's fields, where a new environment can be a team's join link. */
export function KinJoinLinkHint(props: { readonly routeTarget: unknown }) {
  if (props.routeTarget !== null || !kinWebAcceptsPastedJoinLinks()) return null;
  return (
    <span className="mt-1 block text-2xs text-muted-foreground">
      <T>Paste your team's join link into Host and leave the pairing code blank.</T>
    </span>
  );
}

/** Once a pasted join link is saved, the chats open on that team. */
export function useOpenJoinedTeam() {
  const router = useRouter();
  return (submitted: object, environmentId: EnvironmentId) => {
    if (!("pairingUrl" in submitted)) return;
    chooseKinHost(environmentId);
    void router.navigate({ to: "/kin" });
  };
}
