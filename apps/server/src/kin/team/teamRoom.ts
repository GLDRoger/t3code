import {
  KIN_TEAM_ROOM_TEAM_ID,
  KinAgentId,
  KinChatId,
  type KinOrgId,
  type KinPersonId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { linkMatcher } from "../chat/messageLinks.ts";
import { ownerLevel } from "../people/KinAccess.ts";

export const TEAM_ROOM_TITLE = "Team room";
/** The owner side's mute in the Team room: it lasts until they unmute, which nothing offers. */
export const TEAM_ROOM_MUTED = "9999-12-31T23:59:59.999Z";

/** The org's Team room, or null before agents first talk there. */
export const teamRoomOf = Effect.fn("KinTeamRoom.of")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ chatId: string }>`SELECT chat_id AS "chatId" FROM kin_chats
    WHERE org_id = ${orgId} AND kind = 'team_group' AND team_id = ${KIN_TEAM_ROOM_TEAM_ID}
      AND archived_at IS NULL ORDER BY created_at LIMIT 1`;
  return row === undefined ? null : KinChatId.make(row.chatId);
});

/** The agents `body` names, first-named first: the names the clients draw as links. */
export const namedAgents = <A extends { readonly name: string; readonly ownerChatId: string }>(
  body: string,
  agents: ReadonlyArray<A>,
): ReadonlyArray<A> => {
  const match = linkMatcher(
    agents.map((agent) => ({
      name: agent.name,
      to: { _tag: "chat" as const, chatId: agent.ownerChatId },
      note: null,
      chat: true,
    })),
    new Map(),
    false,
  );
  const named: Array<A> = [];
  for (const link of match(body)) {
    const agent = agents.find(
      (one) => link.to._tag === "chat" && one.ownerChatId === link.to.chatId,
    );
    if (agent !== undefined && !named.includes(agent)) named.push(agent);
  }
  return named;
};

/**
 * The agents a person's Team-room message has talk it over: two or more of the owner's live leads
 * in the room that it names, first-named first, when its author is at the owner's level. Else
 * none, and it is an ordinary message. `KinTeam.personAsked` opens their discussion from this, and
 * a composer's waiting message (`KinQueuedSends`) is kept for the same agents.
 */
export const talkedOverBy = Effect.fn("KinTeamRoom.talkedOverBy")(function* (input: {
  readonly orgId: KinOrgId;
  readonly chatId: KinChatId;
  readonly personId: KinPersonId;
  readonly body: string;
  readonly ownerPersonId: KinPersonId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, chatId } = input;
  if ((yield* teamRoomOf(orgId)) !== chatId) return [];
  if (!(yield* ownerLevel(orgId, input.personId))) return [];
  const agents = yield* sql<{ agentId: string; name: string; ownerChatId: string }>`SELECT
      l.agent_id AS "agentId", l.name, l.owner_chat_id AS "ownerChatId" FROM kin_leads l
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      AND a.role = 'lead' AND a.retired_at IS NULL
    JOIN kin_chat_members m ON m.org_id = l.org_id AND m.chat_id = ${chatId}
      AND m.principal_kind = 'agent' AND m.agent_id = l.agent_id AND m.left_at IS NULL
    WHERE l.org_id = ${orgId} AND a.owner_person_id = ${input.ownerPersonId}
    ORDER BY a.created_at, l.agent_id`;
  const named = namedAgents(input.body, agents);
  return named.length < 2 ? [] : named.map((agent) => KinAgentId.make(agent.agentId));
});
