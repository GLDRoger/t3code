import { kinJoinReadProblem } from "@t3tools/client-runtime/kin/kinJoin";
import { inspectKinJoinLink } from "@t3tools/shared/kinJoinLink";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { kinWebAcceptsPastedJoinLinks } from "./kinWebOnly";

/** Text naming a teammate's join link, good or not, is never split into a host and a code. */
export const namesKinJoinLink = (text: string) => inspectKinJoinLink(text)._tag !== "NotALink";

/**
 * A join link pasted into Add environment's Host, or null when Host holds none. Shaped as T3's
 * pairing fields; the dialog spreads `pairingUrl` into the connect input, which redeems it as an
 * invite that may only add a new environment.
 */
export function readPastedKinJoin(
  host: string,
  resolve: MessageResolver,
  allow: () => boolean = kinWebAcceptsPastedJoinLinks,
) {
  const join = inspectKinJoinLink(host);
  if (join._tag === "NotALink") return null;
  if (join._tag !== "Link") throw new Error(resolve(kinJoinReadProblem(join._tag)));
  if (!allow())
    throw new Error(resolve(msg("Open your team's join link in your browser instead.")));
  return {
    host: join.url,
    pairingCode: "",
    pairingUrl: join.url,
    newEnvironmentOnly: true,
  } as const;
}
