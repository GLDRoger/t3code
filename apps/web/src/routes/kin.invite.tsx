import {
  KIN_JOIN_LINK_BROKEN,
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
import { getTranslationsSnapshot, GTProvider, T, useMessages } from "gt-react";
import { Suspense, use, useState } from "react";

import { readBrowserClientSettings } from "../clientPersistenceStorage";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { acceptKinInvite, kinInviteMayRetry } from "../kin/kinInviteAccept";
import { kinInviteLocale } from "../kin/kinInviteLanguage";

async function joinHere(link: string, again = false): Promise<InviteStep> {
  const target = resolveKinInviteTarget(link);
  if (target === null) return "broken";
  const outcome = await acceptKinInvite(target.credential, { again });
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

// The web's own copies of `KIN_JOIN_UNREACHABLE` and `KIN_JOIN_FAILED`: those are plain strings
// that the phone app also shows, and wrapping them would change the phone app's catalogs too.
const kinJoinUnreachable = (
  <T>
    Couldn't reach your team's Avalon Flow. Check your connection and try again. If it still won't
    open, ask your team for a new link.
  </T>
);
const kinJoinFailed = (
  <T>Couldn't join. Try again, or ask your team for a new link if it keeps happening.</T>
);

type InviteStep =
  | "choose"
  | "accepted"
  | "spent"
  | "limit"
  | "insecure"
  | "broken"
  | "unreachable"
  | "failed";

function inviteLocale(): string | null {
  // Unreadable settings count as saved: the page keeps its language and the join still runs.
  let hasSavedSettings = true;
  try {
    hasSavedSettings = readBrowserClientSettings() !== null;
  } catch {
    // Storage is blocked or holds something that no longer decodes.
  }
  return kinInviteLocale(hasSavedSettings, navigator.languages);
}

interface InviteStart {
  readonly step: InviteStep;
  readonly appScheme: string | null;
}

export const Route = createFileRoute("/kin/invite")({
  // Decides nothing slow: the app draws only once this settles, and the page carries the wait.
  beforeLoad: async (): Promise<{
    readonly link: string;
    readonly start: Promise<InviteStart>;
    readonly locale: string | null;
  }> => {
    const link = window.location.href;
    const locale = inviteLocale();
    // Loaded before the page draws, so it opens in that language rather than switching from English.
    if (locale !== null) await getTranslationsSnapshot(locale).catch(() => undefined);
    return { link, start: startInvite(link), locale };
  },
  component: KinInviteRoute,
});

async function startInvite(link: string): Promise<InviteStart> {
  const read = inspectKinJoinLink(link, { exact: true });
  if (read._tag !== "Link") {
    // Read exactly, the page's own address is never ambiguous; any other refusal is a damaged link.
    return { step: read._tag === "Insecure" ? "insecure" : "broken", appScheme: null };
  }
  // The phone app may be installed, and opening the link here would spend it before it got there.
  if (kinJoinOffersApp(navigator.userAgent)) {
    return { step: "choose", appScheme: await hostAppScheme() };
  }
  return { step: await joinHere(link), appScheme: null };
}

// In the page's language: GT shows the line once that catalog has loaded, never English first.
// A phone browser hasn't joined yet: it is still finding out whether to offer the app.
function KinInvitePending() {
  return (
    <StandalonePage>
      <p className="text-sm text-muted-foreground">
        {kinJoinOffersApp(navigator.userAgent) ? <T>One moment.</T> : <T>Joining your team…</T>}
      </p>
    </StandalonePage>
  );
}

// A new link pasted into this tab changes only the fragment: it starts over, not with the old result.
// A visitor who never chose a language sees this page in the browser's; nothing is saved.
function KinInviteRoute() {
  const { link, locale } = Route.useRouteContext();
  const view = (
    <Suspense fallback={<KinInvitePending />}>
      <KinInviteView key={link} />
    </Suspense>
  );
  return locale === null ? view : <GTProvider locale={locale}>{view}</GTProvider>;
}

function KinInviteView() {
  const context = Route.useRouteContext();
  const start = use(context.start);
  const m = useMessages();
  const [step, setStep] = useState(start.step);
  const [joining, setJoining] = useState(false);
  const [triedApp, setTriedApp] = useState(false);
  return (
    <StandalonePage>
      {step === "accepted" ? (
        <StandalonePageHeader title={<T>Opening your chats</T>} description={<T>One moment.</T>} />
      ) : step === "limit" ? (
        <StandalonePageHeader
          title={<T>You already have 10 devices signed in</T>}
          description={
            <T>Remove one you no longer use in Your devices, then make a new link for this one.</T>
          }
        />
      ) : step === "insecure" ||
        step === "broken" ||
        step === "unreachable" ||
        step === "failed" ? (
        <>
          <StandalonePageHeader
            title={<T>Can't open this join link</T>}
            description={
              step === "insecure"
                ? m(kinJoinReadProblem("Insecure"))
                : step === "broken"
                  ? m(KIN_JOIN_LINK_BROKEN)
                  : step === "unreachable"
                    ? kinJoinUnreachable
                    : kinJoinFailed
            }
          />
          {kinInviteMayRetry(step) ? (
            <div className="mt-6 flex flex-wrap gap-2">
              <Button
                disabled={joining}
                onClick={async () => {
                  setJoining(true);
                  setStep(await joinHere(window.location.href, true));
                  setJoining(false);
                }}
              >
                <T>Try again</T>
              </Button>
            </div>
          ) : null}
        </>
      ) : step === "spent" ? (
        <StandalonePageHeader
          title={<T>This invite link no longer works</T>}
          description={
            <T>
              Invite links open once and stop working after a while. Ask the person who sent it for
              a new one.
            </T>
          }
        />
      ) : (
        <>
          <StandalonePageHeader
            title={<T>Join your team</T>}
            description={
              start.appScheme === null ? (
                <T>This link works once.</T>
              ) : (
                <T>
                  This link works once. Open it in the app if it's on this phone, or carry on here
                  in the browser.
                </T>
              )
            }
          />
          <div className="mt-6 flex flex-wrap gap-2">
            {start.appScheme === null ? null : (
              <Button
                render={
                  <a
                    href={buildKinJoinAppLink(start.appScheme, window.location.href)}
                    onClick={() => setTriedApp(true)}
                  />
                }
              >
                <T>Open in the app</T>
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
              <T>Continue in the browser</T>
            </Button>
          </div>
          {triedApp ? (
            <p className="mt-4 text-sm text-muted-foreground">
              <T>
                Don't have the app? Ask whoever invited you for it, or continue in the browser. This
                link still works.
              </T>
            </p>
          ) : null}
        </>
      )}
    </StandalonePage>
  );
}
