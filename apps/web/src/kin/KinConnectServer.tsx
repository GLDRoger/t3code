import { KIN_NO_HOST } from "@t3tools/client-runtime/kin/kinScreenState";
import { useState } from "react";
import { useMessages } from "gt-react";

import { AddEnvironmentDialog } from "../components/settings/AddEnvironmentDialog";
import { Button } from "../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "../components/ui/empty";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { kinWebAcceptsPastedJoinLinks } from "./kinWebOnly";
import { useEnvironments } from "../state/environments";

const COPY = KIN_NO_HOST;

/**
 * No server with Kin here, and the way to add one: the dialog Settings → Environments uses. Once
 * one is added the Kin host finds it and this gives way to the chats. `inList`: the chat list,
 * which on a wide window sits beside the page that says the rest, so it keeps only the first lines.
 */
export function KinConnectServer(props: { readonly inList?: boolean }) {
  const m = useMessages();
  const wide = useMediaQuery("md");
  const full = props.inList !== true || !wide;
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>{m(COPY.title)}</EmptyTitle>
        <EmptyDescription>{m(COPY.detail)}</EmptyDescription>
        {full ? (
          <EmptyDescription>
            {m(kinWebAcceptsPastedJoinLinks() ? COPY.linkFrom : COPY.linkFromBrowser)}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      {full ? (
        <EmptyContent>
          <KinConnectServerButton />
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

/** "Connect a server", opening the add-environment dialog. */
export function KinConnectServerButton() {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savedEnvironments = useEnvironments().environments.filter(
    (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
  );
  return (
    <AddEnvironmentDialog
      open={open}
      routeTarget={null}
      error={error}
      savedEnvironments={savedEnvironments}
      trigger={<Button size="sm">{m(COPY.action)}</Button>}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
      onErrorChange={setError}
    />
  );
}
