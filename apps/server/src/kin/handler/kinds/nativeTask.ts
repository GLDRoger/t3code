import {
  KinAgentId,
  KinChatId,
  KinEvent,
  KinEventId,
  KinScheduledTaskCard,
  type KinOrgId,
  type KinTriggerFired,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Repository from "../../chat/KinChatRepository.ts";
import * as KinBudget from "../../lead/KinBudget.ts";
import * as LeadDelivery from "../../lead/LeadDelivery.ts";
import { isOrgPaused } from "../../lead/orgState.ts";
import {
  askerOf,
  cardChatFor,
  directChatWith,
  firingOrigin,
  sharedChatOf,
  theirDirectChat,
  wordsReadable,
} from "../../triggers/deferralOrigin.ts";
import { hex } from "../../triggers/deferrals.ts";
import * as KinSchedules from "../../triggers/kinSchedules.ts";
import { budgetAllows } from "../admit.ts";
import { makeCheckIn } from "./checkIn.ts";
import { notice, scheduledTaskWidgetId, taskFallback } from "./task.ts";

const decodeEvent = Schema.decodeUnknownEffect(KinEvent);
const decodeCard = Schema.decodeUnknownEffect(KinScheduledTaskCard);
const skipped = { outcome: "skipped" } as const;

/** A schedule as `sharedChatOf` reads it: set for its chat when its row's audience is 'shared'. */
export const sourceOf = (
  row: Pick<KinSchedules.KinSchedule, "chatId" | "sourceEvent" | "audience">,
) => ({
  chat: row.chatId,
  source_event: KinEventId.make(row.sourceEvent),
  ...(row.audience === "shared" ? { for_chat: true as const } : {}),
});

/** The lead a schedule's row names, if it is still a live lead. */
export const scheduleLead = Effect.fn("KinScheduledTasks.scheduleLead")(function* (
  sql: SqlClient.SqlClient,
  orgId: KinOrgId,
  agentId: string,
) {
  const [row] = yield* sql<{ agentId: string; name: string; ownerChatId: string }>`
      SELECT l.agent_id AS "agentId", l.name, l.owner_chat_id AS "ownerChatId" FROM kin_leads l
      JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
        AND a.role = 'lead' AND a.retired_at IS NULL
      WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId}`;
  return row === undefined
    ? undefined
    : {
        agentId: KinAgentId.make(row.agentId),
        name: row.name,
        ownerChatId: KinChatId.make(row.ownerChatId),
      };
});

export const makeNativeTask = Effect.fn("KinHandler.makeNativeTask")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* Repository.KinChatRepository;
  const budget = yield* KinBudget.KinBudget;
  const deliveries = yield* LeadDelivery.KinLeadDelivery;
  const cards = yield* LeadDelivery.makeCardWriter;
  const prepareCheckIn = yield* makeCheckIn();
  const postNotice = Effect.fn("KinScheduledTasks.notice")((...args: Parameters<typeof notice>) =>
    notice(...args).pipe(Effect.provideService(Repository.KinChatRepository, repo)),
  );
  /**
   * One run of a native schedule. Its row says which lead, chat and audience; the task's prompt
   * is acted on only while it hashes to what the owner set up. An edited one is put to the lead
   * once, in the owner's chat, to ask; later runs skip until the owner confirms it.
   */
  const prepare = Effect.fn("KinScheduledTasks.runNative")(function* (
    fire: KinTriggerFired,
    now: number,
  ) {
    const { orgId, payload } = fire;
    if (payload.kind !== "time" || payload.subject.type !== "scheduled_task") return;
    const schedule = yield* KinSchedules.readSchedule(sql, orgId, payload.subject.itemId);
    if (schedule === undefined) return Effect.succeed(skipped);
    const manual = fire.fireId.endsWith(":manual");
    const task = yield* KinSchedules.readNativeTask(sql, schedule.taskId);
    const lead = yield* scheduleLead(sql, orgId, schedule.agentId);
    const hash = task === undefined ? undefined : yield* KinSchedules.promptSha256(task.prompt);
    const confirmed = hash === schedule.contentSha256;
    const hadLead = lead !== undefined;
    const admitted = yield* budgetAllows(budget, orgId, lead, "P2");
    const paused = yield* isOrgPaused(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const checkIn =
      schedule.checkIn === 1 && confirmed && admitted && !paused && lead !== undefined
        ? yield* prepareCheckIn(orgId, lead.agentId, schedule.scheduleId, manual)
        : undefined;
    return Effect.gen(function* () {
      const row = yield* KinSchedules.readSchedule(sql, orgId, schedule.scheduleId);
      // Deleted, or paused (from the card or T3's screen, a Run now too), or its setter gone
      // since the slot fired: drop the fire.
      if (
        row === undefined ||
        task === undefined ||
        hash === undefined ||
        row.deletedAt !== null ||
        !(yield* KinSchedules.runnable(sql, row, task))
      )
        return skipped;
      // Prepared outside facts and budget only apply to this assignment and wording.
      if (
        row.agentId !== schedule.agentId ||
        row.checkIn !== schedule.checkIn ||
        row.contentSha256 !== schedule.contentSha256
      )
        return;
      const lead = yield* scheduleLead(sql, orgId, row.agentId);
      if (lead !== undefined && !hadLead) return;

      // A shared chat's own routine runs there, as its lead; an unconfirmed wording never does.
      const chatOwn =
        lead === undefined || !confirmed
          ? undefined
          : yield* sharedChatOf(sql, orgId, sourceOf(row));
      // Set up for someone alone in their own chat with the lead (a co-owner's too): it runs there.
      const theirs =
        lead === undefined || !confirmed || chatOwn !== undefined
          ? undefined
          : yield* theirDirectChat(sql, orgId, row.chatId, lead.agentId);
      const lane = chatOwn?.open === true ? chatOwn.chatId : theirs;
      // Words set before someone now reading the room joined: the room's turn gets none of them.
      const withheld =
        chatOwn?.open === true && !(yield* wordsReadable(sql, orgId, row.sourceEvent));
      // An unconfirmed wording is asked about in the owner's chat, as an owner-only turn.
      const origin =
        lead === undefined || !confirmed
          ? undefined
          : yield* firingOrigin(
              sql,
              orgId,
              { chat: row.chatId, source_event: KinEventId.make(row.sourceEvent) },
              lead,
            );
      const itemId = row.scheduleId;
      const widget = yield* repo.getWidget({
        orgId,
        widgetId: scheduledTaskWidgetId(orgId, itemId),
      });
      const card = Option.isSome(widget)
        ? Option.getOrUndefined(yield* decodeCard(widget.value.state).pipe(Effect.option))
        : undefined;
      const every = KinSchedules.everyOf(task, row.looseAt) ?? card?.every;
      if (every === undefined) return skipped;
      const base: KinScheduledTaskCard = {
        itemId,
        title: withheld ? "" : task.title,
        every,
        timeZone: KinSchedules.hostTimeZone(),
        status: task.enabled === 1 ? "active" : "paused",
        nextRunAt: task.nextRunAt,
        around: KinSchedules.isAround(task, row.looseAt),
        lastRun: card?.lastRun ?? null,
        ...(card?.askedBy === undefined ? {} : { askedBy: card.askedBy }),
      };
      const at = fire.dueAt;
      const settleCard = (lastRun: KinScheduledTaskCard["lastRun"]) =>
        Option.isSome(widget) ? cards.update(widget.value, { ...base, lastRun }, now) : Effect.void;
      const title = task.title;
      const skip = Effect.fn("KinScheduledTasks.skipNative")(function* (why: string) {
        yield* settleCard({ at, status: "skipped", note: why });
        const chatId =
          row.checkIn === 1
            ? null
            : yield* cardChatFor(sql, orgId, row.chatId, lead?.ownerChatId ?? null);
        if (chatId === null) yield* Effect.logInfo("Kin check-in skipped", { title, why });
        else yield* postNotice(orgId, chatId, fire.fireId, `Skipped "${title}": ${why}`, now);
        return skipped;
      });
      if (
        paused ||
        (yield* isOrgPaused(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)))
      )
        return yield* skip("Avalon Flow is paused.");
      if (lead === undefined) return yield* skip("there is no agent to run it.");
      if (!admitted) return yield* skip("today's budget is used up.");
      if (checkIn !== undefined)
        return yield* checkIn(
          {
            orgId,
            agentId: lead.agentId,
            scheduleId: itemId,
            title,
            what: task.prompt,
            dueAt: Date.parse(fire.dueAt),
            // Made exact on T3's screen since, it fires at the time shown there.
            looseAt: base.around ? row.looseAt : null,
            manualId: manual ? fire.fireId : undefined,
            zone: KinSchedules.hostTimeZone(),
            at: now,
          },
          at,
          settleCard,
        );
      if (chatOwn !== undefined && !chatOwn.open) {
        // Paused until someone resumes it, so whoever set it is told once.
        yield* sql`UPDATE kin_schedules SET pending_enabled = 0, updated_at = ${now}
            WHERE org_id = ${orgId} AND task_id = ${row.taskId}`;
        const why = `it was for ${chatOwn.name}, which ${lead.name} can no longer post in.`;
        yield* settleCard({ at, status: "skipped", note: `Paused: ${why}` });
        const setter = yield* askerOf(sql, orgId, row.saidBy);
        const to =
          setter === undefined || setter.left === true
            ? undefined
            : yield* directChatWith(sql, orgId, setter.personId, lead.agentId);
        yield* postNotice(
          orgId,
          to ?? lead.ownerChatId,
          fire.fireId,
          `Paused "${title}": ${why}`,
          now,
          "chat",
        );
        return skipped;
      }
      // One run at a time per routine: a slot while the last is still owed or going is skipped.
      const [going] = yield* sql`SELECT 1 FROM kin_lead_deliveries WHERE org_id = ${orgId}
          AND kind = 'scheduled_task' AND widget_id = ${scheduledTaskWidgetId(orgId, itemId)}
          AND status = 'pending' LIMIT 1`;
      if (going !== undefined) {
        const overlapSkipped = (card?.overlapSkipped ?? 0) + 1;
        if (Option.isSome(widget))
          yield* cards.update(
            widget.value,
            {
              ...base,
              lastRun: { at, status: "skipped", note: "the last run was still going" },
              overlapSkipped,
            },
            now,
          );
        return skipped;
      }
      if (!confirmed) {
        if (row.askedSha256 === hash) {
          yield* settleCard({
            at,
            status: "skipped",
            note: "waiting for you to confirm its new wording.",
          });
          return skipped;
        }
        yield* sql`UPDATE kin_schedules SET asked_sha256 = ${hash}, updated_at = ${now}
            WHERE org_id = ${orgId} AND task_id = ${row.taskId}`;
      }
      if (withheld) {
        const setter = yield* askerOf(sql, orgId, row.saidBy);
        const to =
          setter === undefined || setter.left === true
            ? undefined
            : yield* directChatWith(sql, orgId, setter.personId, lead.agentId);
        if (to !== undefined)
          yield* postNotice(
            orgId,
            to,
            `${fire.fireId}:withheld`,
            `"${title}" ran in ${chatOwn?.name ?? "its chat"} without its wording: someone there now couldn't read where you set it. It asked: ${task.prompt}`,
            now,
            "chat",
          );
      }
      const runId = fire.fireId;
      const dedupeKey = `scheduled:${runId}`;
      const eventId = KinEventId.make(`scheduled_${hex(`${orgId.length}:${orgId}${dedupeKey}`)}`);
      const event = yield* decodeEvent({
        _tag: "deferral.due",
        eventId,
        orgId,
        agentId: lead.agentId,
        receivedAt: fire.firedAt,
        provenance: { _tag: "system" },
        dedupeKey,
        subject: { type: "scheduled_task", itemId, runId },
        lateByMs: fire.lateByMs,
        ...(lane === undefined
          ? origin === undefined
            ? {}
            : { origin }
          : { origin: { agentId: lead.agentId, chatId: lane }, chatId: lane }),
      });
      const running = { ...base, lastRun: { at, status: "running" as const } };
      yield* deliveries.handOff(event, {
        orgId,
        eventId,
        kind: "scheduled_task",
        agentId: lead.agentId,
        chatId: lane ?? lead.ownerChatId,
        widget: {
          widgetId: scheduledTaskWidgetId(orgId, itemId),
          type: "scheduled_task",
          state: running,
        },
        fallbackBody: taskFallback(lead.name, title),
        deadlineAt: now + LeadDelivery.DELIVERY_DEADLINE_MS.scheduled_task,
      });
      yield* settleCard(running.lastRun);
      return { outcome: "queued" } as const;
    });
  });

  const failureRecipient = Effect.fn("KinHandler.nativeFailureRecipient")(function* (
    fire: KinTriggerFired,
  ) {
    const { orgId, payload } = fire;
    if (payload.kind !== "time" || payload.subject.type !== "scheduled_task") return;
    const row = yield* KinSchedules.readSchedule(sql, orgId, payload.subject.itemId);
    if (row === undefined || row.deletedAt !== null) return;
    const lead = yield* scheduleLead(sql, orgId, row.agentId);
    if (lead === undefined) return;
    const chatId =
      row.checkIn === 1
        ? lead.ownerChatId
        : yield* cardChatFor(sql, orgId, row.chatId, lead.ownerChatId);
    if (chatId === null) return;
    return { chatId, lead, taskId: row.taskId, itemId: payload.subject.itemId };
  });
  const giveUp = Effect.fn("KinHandler.giveUpNative")(function* (
    fire: KinTriggerFired,
    now: number,
  ) {
    const recipient = yield* failureRecipient(fire);
    if (recipient === undefined) return;
    const { chatId, lead, taskId, itemId } = recipient;
    const task = yield* KinSchedules.readNativeTask(sql, taskId);
    yield* postNotice(
      fire.orgId,
      chatId,
      fire.fireId,
      taskFallback(lead.name, task?.title ?? itemId),
      now,
    );
  });

  return {
    prepare,
    giveUp,
    failureMessage: "Kin scheduled run failed",
  } as const;
});
