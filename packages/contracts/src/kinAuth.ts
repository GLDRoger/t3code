/** Chat-only member sessions and endpoint-only coding-agent keys, respectively. */
export const [AuthKinChatScope, AuthKinTasksScope] = ["kin:chat", "kin:tasks"] as const;

type Scopes = readonly string[];
export const inheritsKinChat = (scope: string, granted: Scopes, standard: Scopes) =>
  scope === AuthKinChatScope && standard.every((s) => granted.includes(s));
