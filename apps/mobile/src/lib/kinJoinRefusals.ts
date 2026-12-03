import { kinJoinReadProblem } from "@t3tools/client-runtime/kin/kinJoin";
import type { KinJoinLinkRead } from "@t3tools/shared/kinJoinLink";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { whenRootNavigationReady } from "./rootNavigation";

type Problem = Exclude<KinJoinLinkRead["_tag"], "Link">;

/**
 * Alerts once for each link the app is given. Navigation reads the launch link at start and may
 * read it again once (through the link listener, or a repeated start), which is the same open.
 * Leaving the app ends that: the same link opened again later is a new open and alerts again.
 */
export function kinJoinRefusalAlerts(alert: (problem: Problem) => void) {
  let launch: { readonly url: string; reads: number } | null = null;
  AppState.addEventListener("change", (state) => {
    if (state === "background") launch = null;
  });
  return {
    launched: (url: string | null) => {
      if (url !== null && launch?.url !== url) launch = { url, reads: 0 };
      return url;
    },
    refused: (url: string, problem: Problem) => {
      if (launch?.url === url && ++launch.reads > 1) {
        launch = null;
        return;
      }
      alert(problem);
    },
  };
}

export const joinRefusals = kinJoinRefusalAlerts((problem) =>
  whenRootNavigationReady(() =>
    Dialog.alert(m(msg("Could not open link")), m(kinJoinReadProblem(problem))),
  ),
);
