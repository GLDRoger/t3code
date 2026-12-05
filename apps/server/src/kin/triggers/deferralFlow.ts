import {
  KinDeferralCard,
  KinMemoryItemId,
  KinOrgId,
  KinPersonId,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Chat from "../chat/KinChatServiceKey.ts";
import { KinDeferralSweep } from "../handler/kinds/deferral.ts";
import { makeDeferralReads } from "../handler/kinds/reminder.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import { KinPushSender } from "../push/KinPushSender.ts";
import { settleDue } from "../questions/openQuestions.ts";
import { textLocale, type TextClock } from "../work/companyProfile.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { DeferralSnapshot, makeDeferralRedraw, ownerDateTime, promiserLead } from "./deferrals.ts";
import { deliverHeld } from "./heldDelivery.ts";
import * as Pings from "./pings.ts";

const decodeOnDue = Schema.decodeUnknownEffect(KinDeferralCard.fields.onDue);
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(DeferralSnapshot));
const SWEEP_EVERY_MS = 60_000;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cache = yield* MemoryCache.MemoryCache;
  const chat = yield* Chat.KinChatService;
  const pings = yield* Pings.KinPings;
  const ticks = yield* Scheduler.Scheduler;
  const redraw = yield* makeDeferralRedraw;
  const queue = yield* KinEventQueue.KinEventQueue;
  const records = yield* Effect.serviceOption(KinRecords);
  const { readRun, readCommitted } = yield* makeDeferralReads;
  const push = Option.getOrUndefined(yield* Effect.serviceOption(KinPushSender));
  const sweptAt = new Map<KinOrgId, number>();
  const requests = new Set<KinOrgId>();
  const permit = yield* Semaphore.make(1);

  const prepareChase = Effect.fn("KinDeferralFlow.prepareChase")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead,
    dueAt: number,
    clock: TextClock,
  ) {
    const handle = item.owner ?? item.said_by;
    const [person] = yield* sql<{ personId: string }>`SELECT person_id AS "personId"
      FROM kin_people WHERE org_id = ${orgId} AND handle = ${handle} ORDER BY person_id`;
    const owner = yield* promiserLead(sql, orgId, item);
    if (person === undefined || owner === undefined || item.chat === undefined)
      return `I couldn't chase ${handle}`;
    const put = yield* pings
      .put(
        {
          orgId,
          person: KinPersonId.make(person.personId),
          itemId: item.id,
          chatId: item.chat,
          owner: owner.ownerPersonId,
          ownerChatId: owner.ownerChatId,
          nextStep: `${item.title} was due ${ownerDateTime(dueAt, clock)}. What's the status?`,
        },
        item,
      )
      .pipe(Effect.result);
    if (put._tag === "Failure") {
      yield* Effect.logWarning("Kin deferral chase failed", { orgId, itemId: item.id });
      return `I couldn't chase ${handle}`;
    }
    return null;
  });

  /**
   * Decision cards drawn before taps bound to their item (no fingerprint): drawn again from the
   * committed item with a new revision, so their taps work and an old revision gains none.
   */
  const redrawUnbound = Effect.fn("KinDeferralFlow.redrawUnbound")(function* (
    orgId: KinOrgId,
    now: number,
    clock: TextClock,
  ) {
    const rows = yield* sql<{ itemId: string }>`SELECT item_id AS "itemId" FROM kin_deferral_runs
      WHERE org_id = ${orgId} AND state = 'asked'
        AND json_extract(snapshot_json, '$.drawn') IS NULL ORDER BY item_id`;
    for (const row of rows) {
      const itemId = KinMemoryItemId.make(row.itemId);
      const committed = yield* readCommitted(orgId, itemId);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const run = yield* readRun(orgId, itemId);
          if (run === undefined || run.dueAt === null) return;
          const snapshot = yield* decodeSnapshot(run.snapshot);
          if (snapshot.drawn !== undefined || run.state !== "asked") return;
          yield* redraw({
            orgId,
            itemId,
            run: {
              state: run.state,
              dueAt: run.dueAt,
              onDue: yield* decodeOnDue(run.onDue),
              snapshot,
            },
            item: committed,
            why: [],
            clock,
            now,
          });
        }),
      );
    }
  });

  const sweep = Effect.fn("KinDeferralFlow.sweep")(
    function* (orgId: KinOrgId, onlyRequested = false) {
      const now = yield* Clock.currentTimeMillis;
      const last = sweptAt.get(orgId);
      if (
        !requests.delete(orgId) &&
        (onlyRequested || (last !== undefined && now - last < SWEEP_EVERY_MS))
      )
        return;
      sweptAt.set(orgId, now);
      yield* Effect.gen(function* () {
        const clock = {
          zone: yield* cache.ownerTimeZone(orgId),
          locale: yield* textLocale(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        };
        yield* redrawUnbound(orgId, now, clock);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Kin couldn't redraw an older deferral card", { orgId, cause }),
        ),
      );
      yield* pings.sweep(orgId).pipe(
        Effect.catch((cause) => Effect.logWarning("Kin pings sweep failed", { orgId, cause })),
        // Lines held through someone's quiet hours post once those end.
        Effect.andThen(
          deliverHeld(orgId, chat, push).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.catch((cause) =>
              Effect.logWarning("Kin held lines not delivered", { orgId, cause }),
            ),
          ),
        ),
        Effect.andThen(
          chat
            .sweepAsks(orgId, now)
            .pipe(
              Effect.catch((cause) => Effect.logWarning("Kin asks not settled", { orgId, cause })),
            ),
        ),
        // Open questions whose day came: a default taken, or raised once more, once each.
        Effect.andThen(
          settleDue(orgId, now, { chat, queue, records: Option.getOrUndefined(records) }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.catch((cause) =>
              Effect.logWarning("Kin open questions not settled", { orgId, cause }),
            ),
          ),
        ),
      );
    },
    (effect, orgId, onlyRequested) =>
      Effect.suspend(() =>
        onlyRequested && !requests.has(orgId) ? Effect.void : permit.withPermits(1)(effect),
      ),
  );
  const request = (orgId: KinOrgId) =>
    Effect.sync(() => {
      requests.add(orgId);
    });

  yield* ticks.register(
    "kin-deferral-sweep",
    Effect.gen(function* () {
      // Scheduler maintenance scans organizations; each sweep is org-scoped.
      const orgs = yield* sql<{ orgId: string }>`SELECT org_id AS "orgId" FROM kin_orgs
        ORDER BY org_id`;
      for (const { orgId } of orgs) yield* sweep(KinOrgId.make(orgId), false);
    }).pipe(Effect.catch((cause) => Effect.logWarning("Kin deferral scan failed", { cause }))),
  );
  return KinDeferralSweep.of({ sweep, request, prepareChase });
});

export const layer = Layer.effect(KinDeferralSweep, make).pipe(
  Layer.provide(Pings.layer),
  Layer.provide(MemoryCache.layer),
);
