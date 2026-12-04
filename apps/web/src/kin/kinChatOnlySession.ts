import { sessionIsChatOnly, type AuthSessionState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { __resetServerAuthBootstrapForTests } from "../environments/primary/auth";
import { PrimaryEnvironmentHttpClient } from "../environments/primary/httpClient";
import { runPrimaryHttp } from "../lib/runtime";

let fetchedChatOnly = false;
let chatOnly = false;

/**
 * Takes the session answer T3's sign-in bootstrap already fetched. Only a session that was
 * signed in before this load counts: one a credential signs in here reloads before it is read.
 */
export function noteKinBootstrapSession(session: AuthSessionState, urlCredential: string | null) {
  fetchedChatOnly = !urlCredential && sessionIsChatOnly(session);
}

/** The root route let a session in: from here its readers see what the bootstrap found. */
export function enterKinSession() {
  chatOnly = fetchedChatOnly;
}

/**
 * A teammate's session, which reaches Kin chats and nothing else. Read after the root route
 * loads; it only changes across a full page load, since signing in reloads.
 */
export function isChatOnlySession(): boolean {
  return chatOnly;
}

/** Ends this browser's own session on its server and drops its cookie. */
export async function signOutThisBrowser(): Promise<void> {
  await runPrimaryHttp(
    PrimaryEnvironmentHttpClient.pipe(
      Effect.flatMap((client) => client.auth.signOut({ headers: {} })),
    ),
  );
  fetchedChatOnly = false;
  chatOnly = false;
  // T3 exports no other way to drop its remembered sign-in; this puts its state back to a fresh
  // load's, which the page that follows a sign-out starts from anyway.
  __resetServerAuthBootstrapForTests();
}
