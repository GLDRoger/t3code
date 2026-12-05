import {
  KIN_TEAM_ROOM_TEAM_ID,
  KinChatId,
  KinPersonId,
  type KinEvent,
  type KinOrgId,
  type KinAgentId,
  type KinWakeupId,
} from "@t3tools/contracts";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { keySentSql } from "../chat/keySent.ts";
import { owedNotice } from "../floor/KinFloor.ts";
import { CHAT_ANSWER_TAGS } from "../lead/Audience.ts";
import { billsOnly } from "../lead/billsOnly.ts";
import { outsideTriage } from "../lead/outsideTriage.ts";
import { outsideReview } from "../lead/outsideReview.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { PERSON_TAGS, voiceFor } from "./turnVoice.ts";

/**
 * Where a wake-up's text goes. One wake-up answers one chat: the chat of its highest-priority
 * human message, card tap or reported work, else (a notice wake-up) the lead's direct chat with
 * its owner. `owed`: someone is waiting on words, so silence gets a rescue and then a plain line.
 */
export type Lane = {
  readonly chatId: KinChatId;
  readonly mode: "reply" | "notice";
  readonly voice: "text" | "send";
  readonly owed: boolean;
  readonly leadName: string;
  readonly direct?: true;
  /** A Team-room turn: it speaks only through `team_say`, and passing says nothing. */
  readonly team?: true;
  /**
   * Kin's own review of an outsider's pull request (Kin tells the owner from the post,
   * `askedFor.ts`), or bills read in the background: nothing the model writes reaches a chat.
   */
  readonly quiet?: true;
  /** Bills read in the background: their card tells what wasn't read, so a failure says nothing. */
  readonly bills?: true;
};

/** The same turn-level reply/notice split, for a live reply or a recorded wake-up. */
const turnAsked = (sql: SqlClient.SqlClient, row: "e" | "w") =>
  sql`EXISTS (SELECT 1 FROM kin_events h
    WHERE h.org_id = ${sql.literal(`${row}.org_id`)}
      AND h.agent_id = ${sql.literal(`${row}.agent_id`)}
      AND h.wakeup_id = ${sql.literal(`${row}.wakeup_id`)}
      AND h.tag IN ${sql.in(PERSON_TAGS)})`;

export const stopStarter = Effect.fn("KinReplyBridge.stopStarter")(function* (
  orgId: KinOrgId,
  wakeupId: KinWakeupId,
) {
  const sql = yield* SqlClient.SqlClient;
  // Steering appends event ids; only the original first event can give Stop authority.
  const [starter] = yield* sql<{ personId: KinPersonId; chatId: KinChatId }>`SELECT
      cm.person_id AS "personId", c.chat_id AS "chatId"
    FROM kin_wakeups w
    JOIN kin_events e ON e.org_id = w.org_id AND e.agent_id = w.agent_id
      AND e.event_id = json_extract(w.event_ids, '$[0]')
    JOIN kin_chats c ON c.org_id = e.org_id AND c.chat_id = json_extract(e.json, '$.chatId')
      AND c.archived_at IS NULL
    LEFT JOIN kin_messages m ON m.org_id = e.org_id AND m.chat_id = c.chat_id
      AND m.message_id = json_extract(e.json, '$.messageId') AND m.author_kind = 'human'
      AND NOT ${sql.literal(keySentSql("m.client_message_id"))}
      AND COALESCE(m.client_message_id, '') NOT LIKE 'send:private:%'
    JOIN kin_chat_members cm ON cm.org_id = c.org_id AND cm.chat_id = c.chat_id AND cm.left_at IS NULL
      AND cm.principal_kind = 'person' AND cm.person_id = CASE
        WHEN e.tag IN ('chat.message', 'widget.action') THEN m.author_person_id
        WHEN e.tag = 'chat.reaction' AND json_extract(e.json, '$.provenance._tag') = 'human'
          THEN json_extract(e.json, '$.provenance.personId')
        END
    JOIN kin_people p ON p.org_id = cm.org_id AND p.person_id = cm.person_id AND p.removed_at IS NULL
    WHERE w.org_id = ${orgId} AND w.wakeup_id = ${wakeupId} AND w.aborted_at IS NULL
      AND json_extract(e.json, '$.origin') IS NULL
    ORDER BY cm.member_id LIMIT 1`;
  return starter;
});

/** The lane of a running wake-up, from its stored events; `kin_ask` posts its card there too. */
export const laneFor = Effect.fn("KinReplyBridge.lane")(
  function* (input: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: KinWakeupId;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const [lead] = yield* sql<{ ownerChatId: string; name: string }>`
      SELECT owner_chat_id AS "ownerChatId", name FROM kin_leads
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} ORDER BY agent_id`;
    // A worker's report answers where its work was asked for, as a notice: it owes no reply.
    const [first] = yield* sql<{ chatId: string; asked: number }>`
      SELECT json_extract(json, '$.chatId') AS "chatId",
        ${turnAsked(sql, "e")} AS asked
      FROM kin_events e
      WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId} AND wakeup_id = ${input.wakeupId}
        AND tag IN ${sql.in(CHAT_ANSWER_TAGS)} AND json_extract(json, '$.chatId') IS NOT NULL
      ORDER BY priority, received_at, event_id LIMIT 1`;
    const chatId = first?.chatId ?? lead?.ownerChatId;
    if (chatId === undefined) return Option.none<Lane>();
    const settings = yield* Effect.serviceOption(ServerSettingsService);
    const sendOnly = Option.isSome(settings)
      ? yield* settings.value.getSettings.pipe(
          Effect.map((value) => value.kinTriggerSendOnly),
          Effect.orElseSucceed(() => false),
        )
      : false;
    const tags = sendOnly
      ? (yield* sql<{ tag: KinEvent["_tag"] }>`SELECT tag FROM kin_events
          WHERE org_id = ${input.orgId} AND agent_id = ${input.agentId}
            AND wakeup_id = ${input.wakeupId} ORDER BY event_id`).map(({ tag }) => tag)
      : [];
    const voice = voiceFor({ tags, sendOnly });
    // Kin's own review of an outsider's: nothing the model writes reaches a chat, so no reply can
    // become a question either. One someone asked for answers them.
    const outside = yield* outsideReview(input);
    if ((yield* outsideTriage(input)) !== undefined || (outside !== undefined && !outside.asked))
      return Option.some<Lane>({
        chatId: KinChatId.make(chatId),
        mode: "notice",
        voice,
        owed: false,
        leadName: lead?.name ?? "Agent",
        quiet: true,
      });
    // Bills read in the background (`work/bills.ts`): their batch's card tells what came of them.
    if (yield* billsOnly(input))
      return Option.some<Lane>({
        chatId: KinChatId.make(chatId),
        mode: "notice",
        voice,
        owed: false,
        leadName: lead?.name ?? "Agent",
        quiet: true,
        bills: true,
      });
    // Only discussion turns Kin handed on in the Team room (`team:` keys), nothing else there.
    const [team] = yield* sql<{ others: number }>`SELECT COUNT(e.event_id) FILTER (
        WHERE e.dedupe_key IS NULL OR e.dedupe_key NOT LIKE 'team:%') AS others
      FROM kin_events e JOIN kin_chats c ON c.org_id = e.org_id
        AND c.chat_id = json_extract(e.json, '$.chatId') AND c.team_id = ${KIN_TEAM_ROOM_TEAM_ID}
      WHERE e.org_id = ${input.orgId} AND e.agent_id = ${input.agentId}
        AND e.wakeup_id = ${input.wakeupId} AND c.chat_id = ${chatId}
      HAVING COUNT(e.event_id) > 0`;
    if (team !== undefined && team.others === 0)
      return Option.some<Lane>({
        chatId: KinChatId.make(chatId),
        mode: "notice",
        voice,
        owed: false,
        leadName: lead?.name ?? "Agent",
        team: true,
      });
    const mode = first !== undefined && first.asked === 1 ? "reply" : "notice";
    const waiting = yield* sql`SELECT 1 FROM kin_events e
      WHERE e.org_id = ${input.orgId} AND e.agent_id = ${input.agentId}
        AND e.wakeup_id = ${input.wakeupId} AND ${sql.literal(owedNotice("e"))} LIMIT 1`;
    const [chat] = yield* sql<{ kind: string }>`SELECT kind FROM kin_chats
      WHERE org_id = ${input.orgId} AND chat_id = ${chatId}`;
    return Option.some<Lane>({
      ...(chat?.kind === "direct" ? { direct: true } : {}),
      chatId: KinChatId.make(chatId),
      mode,
      voice,
      owed: mode === "reply" || waiting.length > 0,
      leadName: lead?.name ?? "Agent",
    });
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Kin reply lane unavailable", { cause }).pipe(Effect.as(Option.none<Lane>())),
  ),
);
