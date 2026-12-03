// @effect-diagnostics nodeBuiltinImport:off - Vite configuration also loads before dependency installation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { isCheckoutCacheEndpoint } from "./cacheDeployment.ts";

export const isAvalonCheckout = (root: string) => NodeFS.existsSync(NodePath.join(root, "KIN.md"));

export function remoteCacheUrl(root: string, env = process.env, home = NodeOS.homedir()) {
  const avalon = isAvalonCheckout(root);
  if (!avalon && env.VP_REMOTE_CACHE_URL) return env.VP_REMOTE_CACHE_URL;
  try {
    const { endpoint } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, ".task-cache.json"), "utf8"),
    );
    if (!isCheckoutCacheEndpoint(avalon, endpoint)) return;
    if (env.VP_REMOTE_CACHE_URL) {
      const url = new URL(env.VP_REMOTE_CACHE_URL);
      const base = new URL(url);
      base.username = "";
      base.password = "";
      return base.href === endpoint ? url.href : undefined;
    }
    const credentials = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, ".config/t3-task-cache/credentials.json"), "utf8"),
    );
    const credential = credentials[endpoint];
    if (typeof credential?.name !== "string" || typeof credential.token !== "string") return;
    const url = new URL(endpoint);
    url.username = credential.name;
    url.password = credential.token;
    return url.href;
  } catch {
    // Missing or damaged optional setup must not prevent ordinary project commands.
    return;
  }
}
