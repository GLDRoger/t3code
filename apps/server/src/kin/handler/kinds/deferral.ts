import {
  KinDeferralCard,
  type KinMemoryItemId,
  KinMessageId,
  type KinOrgId,
  type KinTriggerFired,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as Chat from "../../chat/KinChatServiceKey.ts";
import { iso } from "../../dayText.ts";
import * as MemoryCache from "../../memory/MemoryCache.ts";
import { readGithubLinks } from "../../triggers/deferralGithub.ts";
import {
  DeferralSnapshot,
  HEADS_UP_MS,
  ownerDateTime,
  snapshotChanges,
  askCopy,
  decisionActions,
  deferralFingerprint,
  deferralLead,
  deferredSectionOff,
  startsAtLevel,
  makeDeferralCards,
  makeDeferralStarter,
} from "../../triggers/deferrals.ts";
import { textLocale, type TextClock } from "../../work/companyProfile.ts";
import { makeDeferralReads } from "./reminder.ts";

// The lead runtime supplies the sweep without pulling its watchdog dependencies into the handler.
export class KinDeferralSweep extends Context.Service<
  KinDeferralSweep,
  {
    readonly sweep: (orgId: KinOrgId, onlyRequested?: boolean) => Effect.Effect<void>;
    readonly request: (orgId: KinOrgId) => Effect.Effect<void>;
    readonly prepareChase: (
      orgId: KinOrgId,
      item: MemoryItemHead,
      dueAt: number,
      clock: TextClock,
    ) => Effect.Effect<string | null, SqlError>;
  }
>()("t3/kin/handler/kinds/deferral/KinDeferralSweep") {}

function dueForFire(
  run: Effect.Success<ReturnType<Effect.Success<typeof makeDeferralReads>["readRun"]>>,
  phase: "heads_up" | "due",
  fireAt: number,
  now: number,
): number | undefined {
  if (run === undefined || run.dueAt === null) return undefined;
  const dueAt = run.dueAt;
  if (phase === "heads_up")
    return run.onDue === "start" &&
      run.state === "armed" &&
      fireAt === dueAt - HEADS_UP_MS &&
      now < dueAt
      ? dueAt
      : undefined;
  return fireAt === dueAt && run.state === "armed" ? dueAt : undefined;
}

const decodeOnDue = Schema.decodeUnknownEffect(KinDeferralCard.fields.onDue);
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(DeferralSnapshot));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(DeferralSnapshot));
const START_LATE_MS = 30 * 60_000;
const skipped = { outcome: "skipped" } as const;

export const makeDeferral = Effect.fn("KinHandler.makeDeferral")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cache = yield* MemoryCache.MemoryCache;
  const chat = yield* Chat.KinChatService;
  const sweeps = yield* KinDeferralSweep;
  const cards = yield* makeDeferralCards;
  const start = yield* makeDeferralStarter;
  const { readRun, readCommitted, cardChat, recordSetAside, skipSetAside } =
    yield* makeDeferralReads;

  const clockFor = Effect.fn("KinHandler.deferralClock")(function* (orgId: KinOrgId) {
    return {
      zone: yield* cache.ownerTimeZone(orgId),
      locale: yield* textLocale(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    };
  });

  /** Whether the item asks a person here other than whoever asked for it. */
  const asksAnother = Effect.fn("KinHandler.asksAnother")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead,
  ) {
    if (item.owner === undefined || item.owner === item.said_by) return false;
    const [person] = yield* sql`SELECT 1 FROM kin_people WHERE org_id = ${orgId}
      AND handle = ${item.owner} AND removed_at IS NULL ORDER BY person_id LIMIT 1`;
    return person !== undefined;
  });

  const prepareAct = Effect.fn("KinHandler.prepareDeferralAct")(function* (
    fire: KinTriggerFired,
    itemId: KinMemoryItemId,
    dueAt: number,
    run: NonNullable<Effect.Success<ReturnType<typeof readRun>>>,
    committed: Effect.Success<ReturnType<typeof readCommitted>>,
    now: number,
  ) {
    const { orgId } = fire;
    const snapshot = yield* decodeSnapshot(run.snapshot);
    const item = committed?.head;
    const skippedRecord = yield* recordSetAside(orgId, item, now).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      NodeSqliteClient.readOnly,
    );
    const onDue = yield* decodeOnDue(run.onDue);
    const clock = yield* clockFor(orgId);
    const gates: Array<string> = [];
    if (skippedRecord === undefined && onDue === "start") {
      const github = yield* readGithubLinks(orgId, item?.links ?? snapshot.links);
      gates.push(...snapshotChanges(snapshot, item, github));
      gates.push("Avalon Flow asks before every start for now");
    }
    // No memory or GitHub I/O inside the handler's write transaction.
    return Effect.gen(function* () {
      const reasons = [...gates];
      const current = yield* readRun(orgId, itemId);
      // Moved or handled since the reads above: classify again on the next tick.
      if (
        current?.onDue !== run.onDue ||
        current.state !== run.state ||
        current.dueAt !== run.dueAt ||
        current.snapshot !== run.snapshot
      )
        return;
      const title = item?.title ?? itemId;
      if (
        yield* deferredSectionOff(orgId, title, item?.links).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        )
      ) {
        return;
      }
      if (skippedRecord !== undefined) {
        yield* skipSetAside(orgId, itemId, run, snapshot, skippedRecord, now);
        return { outcome: "skipped" } as const;
      }
      const lead = yield* deferralLead(sql, orgId, item);
      // A tap's start needs the item's chat and source event, which the run keeps from here on.
      const startable = item !== undefined && lead !== undefined;
      // What the card is drawn from: the links just checked and the committed work, which a
      // tap must still find (`deferralFingerprint`).
      const kept: DeferralSnapshot =
        committed === undefined
          ? snapshot
          : {
              ...snapshot,
              links: committed.head.links,
              source: {
                ...(committed.head.chat === undefined ? {} : { chat: committed.head.chat }),
                ...(committed.head.source_event === undefined
                  ? {}
                  : { sourceEvent: committed.head.source_event }),
              },
              drawn: { fingerprint: deferralFingerprint(committed) },
            };
      const card = (phase: "asked" | "started", text: string) => ({
        itemId,
        title,
        dueAt: iso(dueAt),
        onDue,
        text,
        phase,
        actions: phase === "started" ? [] : decisionActions(startable),
        ...(lead === undefined ? {} : { agent: lead.name }),
      });
      const setState = Effect.fn("KinHandler.setState")(function* (state: string) {
        const json = yield* encodeSnapshot(kept);
        yield* sql`UPDATE kin_deferral_runs SET state = ${state}, snapshot_json = ${json},
          updated_at = ${now}
        WHERE org_id = ${orgId} AND item_id = ${itemId} AND due_at = ${dueAt}
          AND state = ${run.state}`;
      });
      const post = Effect.fn("KinHandler.post")(function* (state: KinDeferralCard) {
        const chatId = yield* cardChat(orgId, item);
        return yield* cards.write({ orgId, itemId, state, chatId, now, saidBy: item?.said_by });
      });
      const ask = Effect.fn("KinHandler.ask")(function* (why: ReadonlyArray<string>) {
        const copy = askCopy({ dueAt, now, clock, startable, why });
        const posted = yield* post({ ...card("asked", copy.text), ...copy });
        yield* setState("asked");
        return posted ? ({ outcome: "posted" } as const) : skipped;
      });

      if (onDue === "start") {
        if (lead === undefined) reasons.push("there is no active agent");
        else if (!startsAtLevel(lead.level)) reasons.push("starting work isn't open to me here");
        if (now - dueAt > START_LATE_MS) reasons.push("it's more than 30 minutes late");
        return yield* ask(reasons);
      } else if (onDue === "ask") {
        // A promise to ask someone else: its lead asks them itself. Asking the asker is a card.
        const started =
          item !== undefined &&
          (yield* asksAnother(orgId, item)) &&
          (yield* start({
            orgId,
            itemId,
            dueAt,
            card: card("started", ""),
            provenance: { _tag: "system" },
            at: Date.parse(fire.firedAt),
            now,
            from: run.state,
            item,
          }));
        if (started) return { outcome: "queued" } as const;
        return yield* ask([]);
      } else if (onDue === "chase") {
        // Inside the transaction, so a chased run always has its ping row.
        const failure =
          item === undefined
            ? "the item is gone"
            : yield* sweeps.prepareChase(orgId, item, dueAt, clock);
        if (failure !== null) return yield* ask([failure]);
        yield* setState("chased");
        return {
          outcome: "queued",
          afterCommit: sweeps.request(orgId),
        } as const;
      }
      return skipped;
    });
  });

  const prepare = Effect.fn("KinHandler.prepareDeferral")(function* (
    fire: KinTriggerFired,
    now: number,
  ) {
    const { orgId, payload } = fire;
    if (payload.kind !== "time" || payload.subject.type !== "deferral") return;
    const { itemId, phase } = payload.subject;
    const run = yield* readRun(orgId, itemId).pipe(NodeSqliteClient.readOnly);
    if (run?.onDue === "remind") return;
    const dueAt = dueForFire(run, phase, Date.parse(fire.dueAt), now);
    if (run === undefined || dueAt === undefined) return { act: Effect.succeed(skipped) };
    const committed = yield* readCommitted(orgId, itemId);
    const prepared = yield* Effect.result(prepareAct(fire, itemId, dueAt, run, committed, now));
    return {
      act: prepared._tag === "Success" ? prepared.success : Effect.fail(prepared.failure),
      title: committed?.head.title ?? itemId,
    };
  });

  const giveUp = Effect.fn("KinHandler.giveUpDeferral")(
    function* (fire: KinTriggerFired, _now: number, _permanent: boolean, title?: string) {
      const { orgId, payload } = fire;
      if (payload.kind !== "time" || payload.subject.type !== "deferral") return;
      const { itemId } = payload.subject;
      const run = yield* readRun(orgId, itemId);
      if (run === undefined || !["start", "ask", "chase"].includes(run.onDue)) return;
      const chatId = yield* cardChat(orgId, undefined);
      if (chatId === null) return;
      const dueAt = run.dueAt ?? Date.parse(fire.dueAt);
      const clock = yield* clockFor(orgId);
      yield* chat.notice({
        orgId,
        chatId,
        messageId: KinMessageId.make(`deferral-failed:${orgId}:${fire.fireId}`),
        audience: "owner",
        body: `I couldn't handle the deferral ${title ?? itemId} due ${ownerDateTime(dueAt, clock)}.`,
      });
    },
    (effect, fire) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Kin deferral failure notice failed", {
            orgId: fire.orgId,
            fireId: fire.fireId,
            cause,
          }),
        ),
      ),
  );

  return {
    prepare,
    giveUp,
    failureMessage: "Kin deferral fire processing failed",
    matches: (payload: KinTriggerFired["payload"]) =>
      payload.kind === "time" && payload.subject.type === "deferral",
  };
});
