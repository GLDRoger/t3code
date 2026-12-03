import type { AuthSessionId, ChatAttachment, OrchestrationV2Command } from "@t3tools/contracts";
import {
  KIN_VISUAL_LIBRARIES,
  KIN_VISUAL_LIBRARY_ROUTE,
  KIN_VISUAL_OUTER_DOCUMENT,
  KIN_VISUAL_PAGE_QUERY,
  kinVisualContentSecurityPolicy,
  kinVisualFileReferences,
  kinVisualPageDocument,
  resolveKinVisualFileReferences,
} from "@t3tools/shared/kinVisual";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as AssetAccess from "../../assets/AssetAccess.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import { parseAttachmentFileExtension } from "../../attachmentStore.ts";
import { base64UrlEncode } from "../../auth/utils.ts";
import { AttachmentClaimError } from "../../orchestration-v2/AttachmentClaims.ts";
import { requestUrl } from "../../requestUrl.ts";
import { kinVisualLibraryPath } from "../visualLibraries.ts";
import * as AttachmentAccess from "./attachmentAccess.ts";
import { isKinAttachmentId } from "./attachmentIds.ts";
import { KIN_MAIL_FILE_OWNER } from "./KinAttachmentStore.ts";

type VisualSource = AttachmentAccess.KinVisualSources & { readonly reader: AuthSessionId };
type AttachmentClaim = Extract<AssetAccess.AssetClaims, { kind: "attachment" }>;

export type AttachmentPolicyResponse = (
  url: URL,
  request: HttpServerRequest.HttpServerRequest,
) => ReturnType<typeof kinVisualResponse>;

export const issueReader = (attachmentId: string, reader: AuthSessionId | undefined) =>
  isKinAttachmentId(attachmentId) ? (reader ?? false) : undefined;

export const authorize = ({ attachmentId, reader }: AttachmentClaim) =>
  isKinAttachmentId(attachmentId)
    ? AttachmentAccess.authorizeAttachmentServe(reader, attachmentId).pipe(
        Effect.map((allowed) => (allowed ? reader : false)),
      )
    : Effect.undefined;

export const present = Effect.fnUntraced(function* (
  path: string,
  claim: AttachmentClaim,
  reader: AuthSessionId | undefined,
) {
  if (reader === undefined) return undefined;
  if (claim.attachmentId.toLowerCase().startsWith(`${KIN_MAIL_FILE_OWNER}-`))
    return { noStore: true, download: true };
  // Every inline chat HTML file is sealed, even when the URL asks for an MCP render.
  if (claim.download || !/\.html?$/i.test(path)) return { noStore: true };
  const sources = { ...(yield* AttachmentAccess.kinVisualSources(claim.attachmentId)), reader };
  const policyResponse: AttachmentPolicyResponse = (url, request) =>
    kinVisualResponse(path, sources, url, request);
  return { noStore: true, policyResponse };
});

const readKinVisualPage = Effect.fn("AssetAccess.readKinVisualPage")(function* (
  path: string,
  visual: VisualSource,
) {
  const bytes = yield* AssetAccess.readMcpAppHtml(path);
  if (bytes === null) return null;
  const html = new TextDecoder().decode(bytes);
  const urls: Record<string, string> = {};
  const signer = yield* AssetSigner.AssetSigner;
  const expiresAt = (yield* Clock.currentTimeMillis) + AssetAccess.ASSET_TOKEN_TTL_MS;
  for (const id of kinVisualFileReferences(html)) {
    const attachmentId = id.toLowerCase();
    const file = visual.files.find((candidate) => candidate.attachmentId === attachmentId);
    const mimeType = file?.mimeType?.split(";", 1)[0]?.trim() ?? "";
    // Pictures, sound and video only: a page never loads a chat's other files.
    const media = /^(?:audio|video)\/[\w!#$&^.+-]+$/i.test(mimeType);
    if (file === undefined || !(media || parseAttachmentFileExtension(attachmentId) === null))
      continue;
    const encodedPayload = base64UrlEncode(
      AssetAccess.encodeAssetClaims({
        version: 1,
        kind: "attachment",
        attachmentId,
        reader: visual.reader,
        ...(media ? { mimeType } : {}),
        expiresAt,
      }),
    );
    const signature = yield* signer.sign(encodedPayload).pipe(Effect.option);
    if (Option.isSome(signature))
      urls[id] = `${AssetAccess.ASSET_ROUTE_PREFIX}/${encodedPayload}.${signature.value}/file`;
  }
  return kinVisualPageDocument(resolveKinVisualFileReferences(html, urls), visual.hosts, {
    brand: visual.brand,
  });
});

const KIN_VISUAL_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), bluetooth=(), payment=()";

const kinVisualResponse = Effect.fn("kinVisualResponse")(function* (
  filePath: string,
  sources: VisualSource,
  url: URL,
  request: HttpServerRequest.HttpServerRequest,
) {
  // Only a frame may ask for the page: opened on its own, nothing would hold its navigation.
  const page =
    url.searchParams.has(KIN_VISUAL_PAGE_QUERY) && request.headers["sec-fetch-dest"] === "iframe";
  const body = page ? yield* readKinVisualPage(filePath, sources) : KIN_VISUAL_OUTER_DOCUMENT;
  if (body === null)
    return HttpServerResponse.text("This page is too large to show.", { status: 413 });
  const bytes = new TextEncoder().encode(body);
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(bytes.byteLength),
    "Content-Security-Policy": kinVisualContentSecurityPolicy(
      page ? "page" : "outer",
      sources.hosts,
    ),
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Permissions-Policy": KIN_VISUAL_PERMISSIONS_POLICY,
    "X-DNS-Prefetch-Control": "off",
  };
  return request.method === "HEAD"
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.uint8Array(bytes, { headers });
});

export const layerKinVisualLibraryRoute = HttpRouter.add(
  "GET",
  `${KIN_VISUAL_LIBRARY_ROUTE}/*`,
  Effect.gen(function* () {
    const url = requestUrl(yield* HttpServerRequest.HttpServerRequest);
    const [version, file, ...rest] = Option.isNone(url)
      ? []
      : url.value.pathname.slice(`${KIN_VISUAL_LIBRARY_ROUTE}/`.length).split("/");
    const library = KIN_VISUAL_LIBRARIES.find((candidate) => `${candidate.name}.js` === file);
    // Any version in the path answers with the pinned build, so a stored page outlives an upgrade.
    const filePath =
      library !== undefined && rest.length === 0 && /^\d+(?:\.\d+){0,2}$/.test(version ?? "")
        ? yield* kinVisualLibraryPath(library)
        : null;
    if (filePath === null) return HttpServerResponse.text("Not Found", { status: 404 });
    return yield* HttpServerResponse.file(filePath, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    }).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("Not Found", { status: 404 })));
  }),
);

export const refuseReservedAttachments = Effect.fn("AttachmentClaims.refuseKinAttachments")(
  function* (attachments: readonly ChatAttachment[]) {
    if (attachments.some((attachment) => isKinAttachmentId(attachment.id)))
      return yield* new AttachmentClaimError({ message: "Attachment not found." });
  },
);

export const refuseReservedCommandAttachments = (command: OrchestrationV2Command) =>
  refuseReservedAttachments([
    ...("attachments" in command ? (command.attachments ?? []) : []),
    ...("attachmentsByQuestionId" in command
      ? Object.values(command.attachmentsByQuestionId ?? {}).flat()
      : []),
  ]);
