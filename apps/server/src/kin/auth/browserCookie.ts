/** WebKit can send a SameSite=Lax cookie on a cross-site sandboxed frame's requests. */
export const ignoresBrowserCookie = (
  headers: Readonly<Record<string, string | undefined>>,
  trustedOrigins: ReadonlySet<string>,
) =>
  headers["sec-fetch-site"] === "cross-site" &&
  !(headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document") &&
  (headers.origin === undefined || !trustedOrigins.has(headers.origin));
