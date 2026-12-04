import * as Effect from "effect/Effect";

import * as primaryAuth from "../environments/primary/auth";
import * as primaryHttp from "../environments/primary/httpClient";
import * as runtime from "../lib/runtime";
import { isKinTeammateGate } from "./kinTeammateGate";

// Looked up by name at use, so a T3 merge that drops one fails here instead of at module load.
function fromT3<T>(value: T | undefined, name: string): T {
  if (typeof value !== "function") throw new Error(`Kin needs T3's ${name}, which is missing.`);
  return value;
}

/**
 * A teammate's session, which reaches Kin chats and nothing else. Read after the root route
 * loads; it only changes across a full page load, since signing in reloads.
 */
export function isChatOnlySession(): boolean {
  const current = fromT3(primaryAuth.currentServerAuthGateState, "currentServerAuthGateState");
  return isKinTeammateGate(current());
}

/** Ends this browser's own session on its server and drops its cookie. */
export async function signOutThisBrowser(): Promise<void> {
  const { PrimaryEnvironmentRequestError } = primaryAuth;
  const RequestError = fromT3(PrimaryEnvironmentRequestError, "PrimaryEnvironmentRequestError");
  const forget = fromT3(primaryAuth.forgetServerAuthGateState, "forgetServerAuthGateState");
  const run = fromT3(runtime.runPrimaryHttp, "runPrimaryHttp");
  const client = fromT3(primaryHttp.PrimaryEnvironmentHttpClient, "PrimaryEnvironmentHttpClient");
  try {
    await run(client.pipe(Effect.flatMap((http) => http.auth.signOut({ headers: {} }))));
  } catch (error) {
    throw RequestError.fromCause({ operation: "sign-out", cause: error });
  }
  forget();
}
