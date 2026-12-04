import { sessionIsChatOnly } from "@t3tools/contracts";

// T3's sign-in imports this file, so it must import nothing from T3's sign-in.
export const isKinTeammateSession = sessionIsChatOnly;

/** A teammate's sign-in gate: it reaches Kin chats and nothing else in the app. */
export const kinTeammateGate = () => ({ status: "authenticated", chatOnly: true }) as const;

export function isKinTeammateGate(gate: unknown): boolean {
  return (
    typeof gate === "object" &&
    gate !== null &&
    "status" in gate &&
    gate.status === "authenticated" &&
    "chatOnly" in gate &&
    gate.chatOnly === true
  );
}
