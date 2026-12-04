import { isPrivateNetworkHost } from "./hostClassification.ts";
import { isAppLinkProtocol, resolveRemotePairingTarget } from "./remote.ts";

export const KIN_INVITE_LINK_PATH = "/kin/invite";

export const buildKinJoinAppLink = (scheme: string, joinLink: string): string =>
  `${scheme}://kin/join?${new URLSearchParams({ link: joinLink })}`;

export const kinLinkCandidates = (text: string): Iterable<string> =>
  text.split(/\s+/).map((word) => word.replace(/^[<("']+|[>)"',.;]+$/g, ""));

export const kinJoinWrapperParam = (url: URL): "link" | null =>
  url.host === "kin" && url.pathname === "/join" ? "link" : null;

export type KinJoinLinkRead =
  | { readonly _tag: "Link"; readonly url: string; readonly origin: string }
  | { readonly _tag: "NotALink" }
  | { readonly _tag: "Invalid" }
  | { readonly _tag: "Insecure" }
  | { readonly _tag: "Ambiguous" };

const NOT_A_LINK = { _tag: "NotALink" } as const;
const INVALID = { _tag: "Invalid" } as const;

// Match the raw path and authority: URL otherwise normalizes dot segments and drops empty userinfo.
const WEB_TARGET = /^https?:\/\/[^/@?#\\%\s]+\/kin\/invite#([\w.-]+)$/i;
const SPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;

function readWebTarget(raw: string, url: URL): KinJoinLinkRead {
  if (
    url.pathname !== KIN_INVITE_LINK_PATH ||
    !WEB_TARGET.test(raw) ||
    SPACE_OR_CONTROL.test(raw) ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return INVALID;
  }
  if (url.protocol === "http:" && !isPrivateNetworkHost(url.hostname)) {
    return { _tag: "Insecure" };
  }
  return { _tag: "Link", url: url.toString(), origin: url.origin };
}

function readWrapper(raw: string, url: URL): KinJoinLinkRead {
  const link = url.searchParams.get("link");
  if (
    !/^[\w-]+:\/\/kin\/join\?link=[^&#]+$/i.test(raw) ||
    SPACE_OR_CONTROL.test(raw) ||
    link === null ||
    !URL.canParse(link)
  ) {
    return INVALID;
  }
  return readWebTarget(link, new URL(link));
}

/** People can paste a whole message, but it must name only one link. */
export function inspectKinJoinLink(
  text: string,
  options?: { readonly exact?: boolean; readonly isAppProtocol?: (protocol: string) => boolean },
): KinJoinLinkRead {
  const isAppProtocol = options?.isAppProtocol ?? isAppLinkProtocol;
  let links = 0;
  let invite: KinJoinLinkRead = NOT_A_LINK;
  const pasted = () => kinLinkCandidates(text.replace(/([,;>])(?=[a-z][\w+.-]*:\/\/)/gi, "$1 "));
  for (const raw of options?.exact ? [text] : pasted()) {
    if (!URL.canParse(raw)) continue;
    const url = new URL(raw);
    const web = /^(?:https?|wss?):$/.test(url.protocol);
    const app = isAppProtocol(url.protocol);
    if (!web && !app && !/^[a-z][\w+.-]*:\/\//i.test(raw)) continue;
    links++;
    if (web && url.pathname === KIN_INVITE_LINK_PATH) invite = readWebTarget(raw, url);
    if (app && kinJoinWrapperParam(url) !== null) invite = readWrapper(raw, url);
    if (links > 1 && invite._tag !== "NotALink") return { _tag: "Ambiguous" };
  }
  return invite;
}

/** A join link stays whole in an address field: its secret is the whole fragment. */
export function kinJoinAddressFields(text: string) {
  const read = inspectKinJoinLink(text);
  if (read._tag === "NotALink") return null;
  return { host: read._tag === "Link" ? read.url : text, code: "" };
}

export function readKinJoinLink(text: string): string | null {
  const read = inspectKinJoinLink(text);
  return read._tag === "Link" ? read.url : null;
}

export function resolveKinInviteTarget(link: string | undefined) {
  if (!link || !URL.canParse(link)) return null;
  const url = new URL(link);
  if (readWebTarget(link, url)._tag !== "Link") return null;
  return resolveRemotePairingTarget({ host: url.origin, pairingCode: url.hash.slice(1) });
}
