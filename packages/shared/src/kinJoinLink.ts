import { getPairingTokenFromUrl, isAppLinkProtocol, remotePairingTarget } from "./remote.ts";

export const KIN_INVITE_LINK_PATH = "/kin/invite";

export const readKinInviteSecret = (url: URL): string =>
  url.pathname === KIN_INVITE_LINK_PATH && getPairingTokenFromUrl(url) === null
    ? url.hash.slice(1).trim()
    : "";

export function resolveKinInviteTarget(link: string | undefined) {
  if (!link || !URL.canParse(link)) return null;
  const url = new URL(link);
  if (!/^(?:https?|wss?):$/.test(url.protocol)) return null;
  const secret = readKinInviteSecret(url);
  return secret ? remotePairingTarget(new URL(url.origin), decodeURIComponent(secret)) : null;
}

export const buildKinJoinAppLink = (scheme: string, joinLink: string): string =>
  `${scheme}://kin/join?${new URLSearchParams({ link: joinLink })}`;

export const kinLinkCandidates = (text: string): Iterable<string> =>
  text.split(/\s+/).map((word) => word.replace(/^[<("']+|[>)"',.;]+$/g, ""));

export const kinJoinWrapperParam = (url: URL): "link" | null =>
  url.host === "kin" && url.pathname === "/join" ? "link" : null;

/** People paste whole messages, so a link may sit among other words. */
export function readKinJoinLink(text: string): string | null {
  for (const candidate of kinLinkCandidates(text)) {
    if (!URL.canParse(candidate)) continue;
    const url = new URL(candidate);
    if (isAppLinkProtocol(url.protocol)) {
      const param = kinJoinWrapperParam(url);
      const wrapped = param && url.searchParams.get(param);
      const inner = wrapped ? readKinJoinLink(wrapped) : null;
      if (inner !== null) return inner;
    } else if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      readKinInviteSecret(url)
    ) {
      return url.toString();
    }
  }
  return null;
}
