import { KIN_JOIN_DEVICE_LIMIT_TITLE } from "@t3tools/client-runtime/kin/kinInviteOnboarding";
import {
  KIN_JOIN_FAILED,
  KIN_JOIN_LINK_BROKEN,
  KIN_JOIN_UNREACHABLE,
  kinJoinOffersApp,
  kinJoinReadProblem,
} from "@t3tools/client-runtime/kin/kinJoin";
import { KIN_INVITE_APP_ROUTE, KinInviteAppResult } from "@t3tools/contracts";
import {
  buildKinJoinAppLink,
  inspectKinJoinLink,
  resolveKinInviteTarget,
} from "@t3tools/shared/kinJoinLink";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { acceptKinInvite } from "../kin/kinInviteAccept";

async function joinHere(link: string): Promise<InviteStep> {
  const target = resolveKinInviteTarget(link);
  if (target === null) return "broken";
  const outcome = await acceptKinInvite(target.credential);
  if (outcome !== "joined") return outcome;
  // A full load, so the connection starts with the new session and the link leaves history.
  window.location.replace("/kin");
  return "accepted";
}

const decodeAppResult = Schema.decodeUnknownOption(KinInviteAppResult);

/** The scheme of the app this host's teammates install, or null when the host doesn't say. */
async function hostAppScheme(): Promise<string | null> {
  try {
    const response = await fetch(KIN_INVITE_APP_ROUTE, { credentials: "same-origin" });
    if (!response.ok) return null;
    return Option.getOrNull(decodeAppResult(await response.json()))?.appScheme ?? null;
  } catch {
    return null;
  }
}

type InviteStep =
  | "choose"
  | "accepted"
  | "spent"
  | "limit"
  | "insecure"
  | "broken"
  | "unreachable"
  | "failed";

export const Route = createFileRoute("/kin/invite")({
  beforeLoad: async (): Promise<{
    readonly link: string;
    readonly step: InviteStep;
    readonly appScheme: string | null;
  }> => {
    const link = window.location.href;
    const read = inspectKinJoinLink(link, { exact: true });
    if (read._tag !== "Link") {
      // Read exactly, the page's own address is never ambiguous; any other refusal is a damaged link.
      return { link, step: read._tag === "Insecure" ? "insecure" : "broken", appScheme: null };
    }
    // The phone app may be installed, and opening the link here would spend it before it got there.
    if (kinJoinOffersApp(navigator.userAgent)) {
      return { link, step: "choose", appScheme: await hostAppScheme() };
    }
    return { link, step: await joinHere(link), appScheme: null };
  },
  component: KinInviteRoute,
});

// A new link pasted into this tab changes only the fragment: it starts over, not with the old result.
function KinInviteRoute() {
  return <KinInviteView key={Route.useRouteContext().link} />;
}

function KinInviteView() {
  const context = Route.useRouteContext();
  const m = useMessages();
  const [step, setStep] = useState(context.step);
  const [joining, setJoining] = useState(false);
  const [triedApp, setTriedApp] = useState(false);
  return (
    <StandalonePage>
      {step === "accepted" ? (
        <StandalonePageHeader title="Opening your chats" description="One moment." />
      ) : step === "limit" ? (
        <StandalonePageHeader
          title={KIN_JOIN_DEVICE_LIMIT_TITLE}
          description="Remove one you no longer use in Your devices, then make a new link for this one."
        />
      ) : step === "insecure" ||
        step === "broken" ||
        step === "unreachable" ||
        step === "failed" ? (
        <StandalonePageHeader
          title={<T>Can't open this join link</T>}
          description={
            step === "insecure"
              ? m(kinJoinReadProblem("Insecure"))
              : step === "broken"
                ? m(KIN_JOIN_LINK_BROKEN)
                : step === "unreachable"
                  ? KIN_JOIN_UNREACHABLE
                  : KIN_JOIN_FAILED
          }
        />
      ) : step === "spent" ? (
        <StandalonePageHeader
          title="This invite link no longer works"
          description="Invite links open once and stop working after a while. Ask the person who sent it for a new one."
        />
      ) : (
        <>
          <StandalonePageHeader
            title="Join your team"
            description={
              context.appScheme === null
                ? "This link works once."
                : "This link works once. Open it in the app if it's on this phone, or carry on here in the browser."
            }
          />
          <div className="mt-6 flex flex-wrap gap-2">
            {context.appScheme === null ? null : (
              <Button
                render={
                  <a
                    href={buildKinJoinAppLink(context.appScheme, window.location.href)}
                    onClick={() => setTriedApp(true)}
                  />
                }
              >
                Open in the app
              </Button>
            )}
            <Button
              variant="outline"
              disabled={joining}
              onClick={async () => {
                setJoining(true);
                setStep(await joinHere(window.location.href));
              }}
            >
              Continue in the browser
            </Button>
          </div>
          {triedApp ? (
            <p className="mt-4 text-sm text-muted-foreground">
              Don't have the app? Ask whoever invited you for it, or continue in the browser. This
              link still works.
            </p>
          ) : null}
        </>
      )}
    </StandalonePage>
  );
}
