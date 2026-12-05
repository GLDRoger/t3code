import { assert, describe, it } from "@effect/vitest";
import {
  KinAgentId,
  KinChatId,
  KinEventId,
  KinMemberId,
  KinMessageId,
  KinOrgId,
  KinPersonId,
  KinWakeupId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { withFixtureClock } from "../fixtureClock.testkit.ts";
import * as Persistence from "../persistence/KinPersistence.ts";
import * as Chat from "../chat/KinChatRepository.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as Cache from "../memory/MemoryCache.ts";
import * as Queue from "./KinEventQueue.ts";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import * as Budget from "./KinBudget.ts";
import { seed, orgId, agentId } from "./WakeupRunner.testkit.ts";

const database = Persistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const layer = Budget.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(Queue.layer, Cache.layer, Hub.layer).pipe(Layer.provideMerge(Chat.layer)),
  ),
  Layer.provideMerge(database),
);
const owner = [{ _tag: "person" as const, orgId, personId: KinPersonId.make("owner") }];
const usage = [
  {
    providerTurnId: "turn",
    usedTokens: 30,
    turnTokenUsage: {
      usageScope: "main_agent" as const,
      usageStatus: "complete" as const,
      hasSubagents: false,
      inputTokens: 20,
      cachedInputTokens: 5,
      outputTokens: 10,
    },
  },
];

describe("KinBudget", () => {
  it.effect(
    "enforces every threshold boundary, worker headroom, and once-daily exhaustion notice",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const budget = yield* Budget.KinBudget;
        const sql = yield* SqlClient.SqlClient;
        // A retired lead that sorts first must not receive the notice.
        const at = "1970-01-01T00:00:00.000Z";
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at, retired_at)
          VALUES ('a-retired', ${orgId}, 'Old', 'lead', 'owner', ${at}, ${at})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('retired-chat', ${orgId}, 'team_group', 0, ${at})`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
          SELECT 'a-retired', org_id, 'Old', level_since, models_json, worker_projects_json, 'retired-chat' FROM kin_leads WHERE org_id = ${orgId}`;
        yield* budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 10 } });
        for (const [remaining, allowed] of [
          [100, [true, true, true, true, true]],
          [41, [true, true, true, true, true]],
          [40, [true, true, true, false, true]],
          [31, [true, true, true, false, true]],
          [30, [true, true, true, false, false]],
          [20, [true, true, true, false, false]],
          [19, [true, true, false, false, false]],
          [0, [true, false, false, false, false]],
        ] as const) {
          yield* sql`UPDATE kin_budget SET lead_units = ${100 - remaining} WHERE org_id = ${orgId}`;
          const admissions = yield* Effect.forEach(["P0", "P1", "P2", "P3", "P4"] as const, (p) =>
            budget.admit(orgId, p),
          );
          assert.deepStrictEqual(
            admissions.map((a) => a.allowed),
            [...allowed],
            `${remaining}%`,
          );
          assert.isTrue(admissions.every((a) => a.atLimit === (remaining === 0)));
        }
        assert.isTrue(yield* budget.admitTask(orgId));
        yield* sql`UPDATE kin_budget SET worker_units = 10 WHERE org_id = ${orgId}`;
        assert.isFalse(yield* budget.admitTask(orgId));
        yield* budget.notifyOwner(orgId, "org");
        yield* budget.notifyOwner(orgId, "org");
        assert.deepStrictEqual(
          yield* sql`SELECT chat_id FROM kin_messages WHERE org_id = ${orgId} ORDER BY message_id`,
          [{ chat_id: "owner-chat" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT exhausted_notified_at FROM kin_budget WHERE org_id = ${orgId} ORDER BY day`,
          [{ exhausted_notified_at: 0 }],
        );
        yield* budget.set(owner, { orgId, limits: { leadUnits: 200, workerUnits: 20 } });
        assert.isTrue((yield* budget.admit(orgId, "P3")).allowed);
        yield* budget.set(owner, { orgId, limits: { leadUnits: 0, workerUnits: 0 } });
        assert.isFalse(yield* budget.admitTask(orgId));
        assert.strictEqual(
          (yield* sql`SELECT message_id FROM kin_messages WHERE org_id = ${orgId} ORDER BY message_id`)
            .length,
          1,
        );
      }).pipe(Effect.provide(layer)),
  );
  it.effect("resets at owner-local midnight across both DST transitions", () => {
    const transitions = [
      ["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", 23],
      ["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", 25],
    ] as const;
    return Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'America/New_York', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
      for (const [start, reset, hours] of transitions) {
        yield* TestClock.setTime(Date.parse(start));
        const before = yield* budget.get(orgId);
        yield* sql`UPDATE kin_budget SET lead_units = 2000000 WHERE org_id = ${orgId} AND day = ${before.day}`;
        assert.strictEqual((yield* budget.admit(orgId, "P3")).nextReset, Date.parse(reset));
        yield* TestClock.adjust(`${hours} hours`);
        const after = yield* budget.get(orgId);
        assert.notEqual(after.day, before.day);
        assert.strictEqual(after.leadUnits, 0);
        assert.isTrue((yield* budget.admit(orgId, "P3")).allowed);
      }
    }).pipe(Effect.provide(layer.pipe(withFixtureClock(Date.parse(transitions[0][0])))));
  });
  it.effect(
    "charges fractional cached usage atomically once, preserving identical retries across days",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const budget = yield* Budget.KinBudget;
        const wakeupId = KinWakeupId.make("wakeup");
        yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'running', '[]')`;
        const first = yield* budget.charge({ orgId, wakeupId, usage });
        assert.strictEqual(first.units, 55.5);
        // The owner sees how much of the day's input the provider's cache served.
        assert.include(yield* budget.get(orgId), { inputTokens: 20, cachedInputTokens: 5 });
        assert.deepStrictEqual(yield* budget.charge({ orgId, wakeupId, usage }), first);
        yield* TestClock.adjust("1 day");
        assert.deepStrictEqual(yield* budget.charge({ orgId, wakeupId, usage }), first);
        assert.strictEqual((yield* budget.get(orgId)).leadUnits, 0);
        assert.deepStrictEqual(
          yield* sql`SELECT lead_units FROM kin_budget WHERE org_id = ${orgId} ORDER BY day`,
          [{ lead_units: 55.5 }, { lead_units: 0 }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT tokens_json FROM kin_wakeups WHERE org_id = ${orgId} ORDER BY wakeup_id`,
          [{ tokens_json: first.tokensJson }],
        );
        const full = [
          { ...usage[0]!, turnTokenUsage: { ...usage[0]!.turnTokenUsage, outputTokens: 11 } },
        ];
        const updated = yield* budget.charge({ orgId, wakeupId, usage: full });
        assert.strictEqual(updated.units, 59.5);
        assert.deepStrictEqual(yield* budget.charge({ orgId, wakeupId, usage: full }), updated);
        assert.strictEqual((yield* budget.get(orgId)).leadUnits, 4);
        // A delegated task's thread bills task units only, and only what it grew by.
        const task = ThreadId.make("invented-task-thread");
        const billed = yield* budget.chargeTask({ orgId, threadId: task, usage });
        assert.deepStrictEqual(yield* budget.chargeTask({ orgId, threadId: task, usage }), billed);
        yield* budget.chargeTask({ orgId, threadId: task, usage: full });
        assert.include(yield* budget.get(orgId), { leadUnits: 4, workerUnits: 59.5 });
        // A nightly dream's turn bills the agents' units, once, and only what it grew by.
        const dream = ThreadId.make("kin-dream:invented:extract");
        const dreamed = yield* budget.chargeDream({ orgId, threadId: dream, usage });
        assert.deepStrictEqual(
          yield* budget.chargeDream({ orgId, threadId: dream, usage }),
          dreamed,
        );
        yield* budget.chargeDream({ orgId, threadId: dream, usage: full });
        assert.include(yield* budget.get(orgId), { leadUnits: 63.5, workerUnits: 59.5 });
        assert.include(
          yield* budget
            .charge({ orgId: KinOrgId.make("foreign"), wakeupId, usage })
            .pipe(Effect.flip),
          { reason: "not_found" },
        );
      }).pipe(Effect.provide(layer)),
  );
  it.effect("keeps one daily figure per org and shows each lead's use, in the notice too", () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const budget = yield* Budget.KinBudget;
      const wakeupId = KinWakeupId.make("wakeup");
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'running', '[]')`;
      yield* budget.charge({ orgId, wakeupId, usage });
      // One daily figure for the org, with each lead's share; the notice names them.
      const at = "1970-01-01T00:00:00.000Z";
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
        VALUES ('growth', ${orgId}, 'Growth', 'lead', 'owner', ${at})`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id, domain)
        SELECT 'growth', org_id, 'Growth', level_since, models_json, worker_projects_json, owner_chat_id, 'growth'
        FROM kin_leads WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
      const growthWakeup = KinWakeupId.make("growth-wakeup");
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${growthWakeup}, 'growth', 'cheap', 0, 'completed', '[]')`;
      yield* budget.charge({
        orgId,
        wakeupId: growthWakeup,
        usage: [...usage, { ...usage[0]!, providerTurnId: "turn-2" }],
      });
      const shared = yield* budget.get(orgId);
      assert.strictEqual(shared.leadUnits, 166.5);
      assert.deepStrictEqual(shared.leads, [
        { agentId: KinAgentId.make("growth"), name: "Growth", leadUnits: 111 },
        { agentId, name: "Lead", leadUnits: 55.5 },
      ]);
      yield* budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 10 } });
      yield* budget.notifyOwner(orgId, "org");
      const [notice] = yield* sql<{
        body: string;
      }>`SELECT body FROM kin_messages WHERE org_id = ${orgId} ORDER BY message_id`;
      assert.include(notice?.body, "Used today: Growth 67%, Lead 33%.");
    }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "charges partial retries only by their positive delta and tolerates unusable usage",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const budget = yield* Budget.KinBudget;
        const cases = [
          {
            id: "partial",
            usedTokens: 30,
            turnTokenUsage: { ...usage[0]!.turnTokenUsage, usageStatus: "partial" as const },
            // A stopped turn costs what its partial ledger says it used, not its last request.
            units: 55.5,
          },
          {
            id: "missing-fields",
            usedTokens: 30,
            turnTokenUsage: undefined,
            units: 30,
          },
          {
            id: "unavailable",
            usedTokens: 30,
            turnTokenUsage: { ...usage[0]!.turnTokenUsage, usageStatus: "unavailable" as const },
            units: 30,
          },
          {
            id: "no-usage",
            usedTokens: undefined,
            turnTokenUsage: undefined,
            units: 0,
          },
          {
            id: "pi-normalized",
            usedTokens: 150,
            turnTokenUsage: {
              ...usage[0]!.turnTokenUsage,
              inputTokens: 140,
              cachedInputTokens: 100,
            },
            units: 90,
          },
          {
            id: "clamp",
            usedTokens: undefined,
            turnTokenUsage: { ...usage[0]!.turnTokenUsage, cachedInputTokens: 100 },
            units: 42,
          },
          {
            id: "other-usage",
            usedTokens: undefined,
            turnTokenUsage: {
              ...usage[0]!.turnTokenUsage,
              otherUsage: { inputTokens: 10, outputTokens: 2 },
            },
            units: 73.5,
          },
          ...[-1, NaN, Infinity].map((bad, i) => ({
            id: `garbage-${i}`,
            usedTokens: 30,
            turnTokenUsage: { ...usage[0]!.turnTokenUsage, inputTokens: bad },
            units: 30,
          })),
        ];
        for (const row of cases) {
          const wakeupId = KinWakeupId.make(row.id);
          yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'running', '[]')`;
          const turn = [
            {
              providerTurnId: row.id,
              usedTokens: row.usedTokens,
              ...(row.turnTokenUsage === undefined ? {} : { turnTokenUsage: row.turnTokenUsage }),
            },
          ];
          const charge = yield* budget.charge({ orgId, wakeupId, usage: turn });
          assert.strictEqual(charge.units, row.units, row.id);
          // The running-spend notice uses the same formula as the charge.
          assert.strictEqual(Budget.unitsOf(turn), row.units, row.id);
          yield* (yield* Queue.KinEventQueue).finish({ orgId, wakeupId, status: "completed" });
          assert.deepStrictEqual(
            yield* sql`SELECT status FROM kin_wakeups WHERE wakeup_id = ${wakeupId}`,
            [{ status: "completed" }],
          );
          assert.isNotNull(
            (yield* sql`SELECT tokens_json FROM kin_wakeups WHERE wakeup_id = ${wakeupId}`)[0]!
              .tokens_json,
          );
          if (row.id === "partial") {
            const full = yield* budget.charge({ orgId, wakeupId, usage });
            assert.strictEqual(full.units, 55.5);
            assert.deepStrictEqual(yield* budget.charge({ orgId, wakeupId, usage }), full);
            assert.deepStrictEqual(yield* budget.charge({ orgId, wakeupId, usage: [] }), full);
          }
        }
        const spent = yield* budget.get(orgId);
        assert.strictEqual(spent.leadUnits, 411);
        // Lead turns' otherUsage (Claude subagents) is lead spend, never worker units.
        assert.strictEqual(spent.workerUnits, 0);
      }).pipe(Effect.provide(layer)),
  );
  it.effect("requires the same-org owner and validates limits before writing", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('member', ${orgId}, 'member', 'Member', '1970-01-01T00:00:00.000Z')`;
      const input = { orgId, limits: { leadUnits: 100, workerUnits: 200 } };
      // No limit is the owner's to choose, as any limit is.
      const none = { orgId, limits: { leadUnits: null, workerUnits: null, teammateUnits: null } };
      for (const asked of [input, none])
        assert.include(
          yield* budget
            .set([{ _tag: "person", orgId, personId: KinPersonId.make("member") }], asked)
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
      assert.include(yield* budget.set([], input).pipe(Effect.flip), { reason: "not_found" });
      // A teammate's read is refused at the service too, not trimmed.
      assert.include(
        yield* budget
          .view([{ _tag: "person", orgId, personId: KinPersonId.make("member") }], orgId)
          .pipe(Effect.flip),
        { reason: "not_allowed" },
      );
      assert.strictEqual((yield* budget.view(owner, orgId)).orgId, orgId);
      for (const bad of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.include(
          yield* budget
            .set(owner, { orgId, limits: { leadUnits: bad, workerUnits: 0 } })
            .pipe(Effect.flip),
          { reason: "invalid_state" },
        );
      }
      const stored = { ...input.limits, teammateUnits: null };
      assert.deepStrictEqual((yield* budget.set(owner, input)).limits, stored);
      const defaultOrg = KinOrgId.make("kin-default");
      const bootstrap = [
        {
          _tag: "person" as const,
          orgId: defaultOrg,
          personId: KinPersonId.make("kin-default-owner"),
        },
      ];
      yield* sql`INSERT INTO kin_orgs VALUES (${defaultOrg}, 'Default', '1970-01-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access) VALUES ('kin-default-owner', ${defaultOrg}, 'owner', 'Owner', '1970-01-01T00:00:00.000Z', 'owner')`;
      const defaults = { orgId: defaultOrg, limits: input.limits };
      assert.deepStrictEqual((yield* budget.set(bootstrap, defaults)).limits, stored);
    }).pipe(Effect.provide(layer)),
  );
  it.effect("has no limit until the owner sets one, and the owner can take one away", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const sql = yield* SqlClient.SqlClient;
      yield* budget.get(orgId);
      yield* sql`UPDATE kin_budget SET lead_units = 50000000, worker_units = 50000000
        WHERE org_id = ${orgId}`;
      const fresh = yield* budget.get(orgId);
      assert.deepStrictEqual(fresh.limits, {
        leadUnits: null,
        workerUnits: null,
        teammateUnits: null,
      });
      const limited = Budget.teammatesLimited(orgId);
      // Nothing stops or warns: every priority runs, tasks start, the cap is lifted.
      const unlimited = Effect.gen(function* () {
        for (const asker of ["owner", "teammate"] as const)
          for (const priority of ["P0", "P1", "P2", "P3", "P4"] as const)
            assert.include(yield* budget.admit(orgId, priority, asker), {
              allowed: true,
              atLimit: false,
              heldBy: null,
            });
        assert.isTrue(yield* budget.admitTask(orgId));
        assert.strictEqual(yield* budget.promptContext(orgId), "no daily limit");
        assert.isFalse(yield* limited);
      });
      yield* unlimited;
      assert.deepStrictEqual(fresh.usual, { leadUnits: 5_000_000, workerUnits: 6_000_000 });
      // Use is still counted and shown, and no limit is ever said to be near.
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, 'unlimited', ${agentId}, 'cheap', 0, 'completed', '[]')`;
      yield* budget.charge({ orgId, wakeupId: KinWakeupId.make("unlimited"), usage });
      assert.strictEqual((yield* budget.get(orgId)).leadUnits, 50000055.5);
      assert.deepStrictEqual(yield* sql`SELECT body FROM kin_messages WHERE org_id = ${orgId}`, []);
      const touched: Array<string> = [];
      const watched = Effect.provideService(KinRefreshObserver, {
        touch: (_org, topic) => Effect.sync(() => void touched.push(topic)),
      });
      // A limit again restores every stop.
      yield* watched(budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 100 } }));
      assert.isFalse((yield* budget.admit(orgId, "P2")).allowed);
      assert.isFalse((yield* budget.admit(orgId, "P2", "teammate")).allowed);
      assert.isFalse(yield* budget.admitTask(orgId));
      assert.strictEqual(yield* budget.promptContext(orgId), "0% of today left");
      assert.isTrue(yield* limited);
      yield* watched(budget.set(owner, { orgId, limits: { leadUnits: null, workerUnits: null } }));
      yield* unlimited;
      assert.deepStrictEqual(touched, ["budget", "budget"]);
      // Teammates' own limit keeps the cap even with none for the agents.
      yield* budget.set(owner, {
        orgId,
        limits: { leadUnits: null, workerUnits: null, teammateUnits: 5 },
      });
      assert.isTrue(yield* limited);
    }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "holds teammates' requests to their own limit, says so where they asked, and tells the owner once",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const budget = yield* Budget.KinBudget;
        const queue = yield* Queue.KinEventQueue;
        const sql = yield* SqlClient.SqlClient;
        const at = "1970-01-01T00:00:00.000Z";
        // Kabir is five and a half hours ahead of the owner, who reads UTC.
        yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, time_zone) VALUES ('mate', ${orgId}, 'mate', 'Kabir', ${at}, 'Asia/Kolkata')`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('group', ${orgId}, 'team_group', 0, ${at})`;
        yield* budget.set(owner, {
          orgId,
          limits: { leadUnits: 1000, workerUnits: 1000, teammateUnits: 50 },
        });
        // A turn Kabir asked for spends from the teammates' limit, and the owner's stays open.
        const claim = (wakeupId: string, eventId: string) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids)
              VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'running', json_array(${eventId}))`;
            yield* sql`UPDATE kin_events SET wakeup_id = ${wakeupId}, state = 'claimed' WHERE event_id = ${eventId}`;
          });
        const ask = (id: string) =>
          ({
            _tag: "chat.message",
            orgId,
            agentId,
            eventId: KinEventId.make(id),
            receivedAt: DateTime.makeUnsafe(0),
            dedupeKey: null,
            provenance: {
              _tag: "human",
              personId: KinPersonId.make("mate"),
              memberId: KinMemberId.make("group-mate"),
            },
            chatId: KinChatId.make("group"),
            messageId: KinMessageId.make(`message-${id}`),
          }) as const;
        yield* queue.enqueue(ask("asked"));
        const wakeupId = KinWakeupId.make("mate-wakeup");
        yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'completed', '[]')`;
        yield* sql`UPDATE kin_events SET wakeup_id = ${wakeupId}, state = 'done' WHERE event_id = 'asked'`;
        yield* budget.charge({ orgId, wakeupId, usage });
        assert.strictEqual((yield* budget.get(orgId)).teammateUnits, 55.5);
        assert.include(yield* budget.admit(orgId, "P2", "teammate"), {
          allowed: false,
          heldBy: "teammates",
        });
        assert.isTrue((yield* budget.admit(orgId, "P2", "owner")).allowed);
        // F52: Kabir's next request waits, and nobody is left guessing.
        const next = ask("next");
        yield* queue.enqueue(next);
        const { nextReset } = yield* budget.admit(orgId, "P2", "teammate");
        yield* claim("held-wakeup", "next");
        for (const _ of [1, 2])
          yield* budget.defer({
            orgId,
            agentId,
            wakeupId: KinWakeupId.make("held-wakeup"),
            events: [next],
            heldBy: "teammates",
            nextReset,
          });
        assert.deepStrictEqual(
          yield* sql`SELECT state, budget_deferred, not_before FROM kin_events WHERE event_id = 'next'`,
          [{ state: "queued", budget_deferred: 1, not_before: nextReset }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT chat_id AS "chatId", body FROM kin_messages
            WHERE org_id = ${orgId} ORDER BY chat_id, message_id`,
          [
            {
              chatId: "group",
              // On Kabir's clock where he asked; the owner's notice stays on the owner's.
              body: "Lead will pick this up at 05:30: today's limit for teammates' requests is used up.",
            },
            {
              chatId: "owner-chat",
              body: "Today's limit for teammates' requests is used up, so they wait until 00:00: Lead (1 request). Raise or remove it in Settings to run them now.",
            },
          ],
        );
        assert.deepStrictEqual((yield* budget.get(orgId)).waiting, {
          until: DateTime.formatIso(DateTime.makeUnsafe(nextReset)),
          agents: [{ agentId, name: "Lead", requests: 1, tasks: 0, other: 0 }],
        });
        // Removing the limit lets what waited run now: nothing is held, so nothing says so.
        yield* budget.set(owner, {
          orgId,
          limits: { leadUnits: null, workerUnits: null, teammateUnits: null },
        });
        assert.deepStrictEqual((yield* budget.get(orgId)).waiting?.agents, []);
        assert.deepStrictEqual(
          yield* sql`SELECT budget_deferred, not_before FROM kin_events WHERE event_id = 'next'`,
          [{ budget_deferred: 0, not_before: null }],
        );
      }).pipe(Effect.provide(layer)),
  );
  it.effect("warns the owner once a day at 80% of a limit they set", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const sql = yield* SqlClient.SqlClient;
      yield* budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 100 } });
      for (const id of ["one", "two", "three"]) {
        const wakeupId = KinWakeupId.make(id);
        yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'completed', '[]')`;
        yield* budget.charge({
          orgId,
          wakeupId,
          usage: [{ providerTurnId: id, usedTokens: 30 }],
        });
      }
      assert.deepStrictEqual(
        yield* sql`SELECT body FROM kin_messages WHERE org_id = ${orgId} ORDER BY message_id`,
        [
          {
            body: "Your agents have used 80% of today's limit. At the limit only your own messages run until 00:00. You can raise or remove the limit in Settings.",
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );
  it.effect.each([
    { name: "without a settings row", json: null, warnAt: 80 },
    { name: "with a lower warning", json: '{"dailyLimitWarnAtPercent":50}', warnAt: 50 },
    { name: "with the warning off", json: '{"dailyLimitWarnAtPercent":"off"}', warnAt: null },
    { name: "with an invalid threshold", json: '{"dailyLimitWarnAtPercent":49}', warnAt: 80 },
    { name: "with malformed JSON", json: "{", warnAt: 80 },
  ])("keeps daily admission correct $name", ({ json, warnAt }) =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const sql = yield* SqlClient.SqlClient;
      if (json !== null)
        yield* sql`INSERT INTO kin_company_settings (org_id, settings_json, rev) VALUES (${orgId}, ${json}, 1)`;
      yield* budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 100 } });
      const notices = sql`SELECT body FROM kin_messages WHERE message_id LIKE 'kin-budget-warning:%'`;
      const charge = (usedTokens: number) =>
        budget.chargeDream({
          orgId,
          threadId: ThreadId.make(`dream-${usedTokens}`),
          usage: [{ providerTurnId: `turn-${usedTokens}`, usedTokens }],
        });
      yield* charge((warnAt ?? 80) - 1);
      assert.isEmpty(yield* notices);
      yield* charge(1);
      assert.deepStrictEqual(
        yield* notices,
        warnAt === null
          ? []
          : [
              {
                body: `Your agents have used ${warnAt}% of today's limit. At the limit only your own messages run until 00:00. You can raise or remove the limit in Settings.`,
              },
            ],
      );
      yield* charge(100 - (warnAt ?? 80));
      if (warnAt === null) assert.isEmpty(yield* notices);
      const refused = yield* budget.admit(orgId, "P3");
      assert.deepInclude(refused, { allowed: false, atLimit: true, heldBy: "org" });
      assert.isTrue((yield* budget.admit(orgId, "P0")).allowed);
      yield* budget.notifyOwner(orgId, "org");
      assert.deepStrictEqual(
        yield* sql`SELECT body FROM kin_messages WHERE message_id LIKE 'kin-budget:%'`,
        [
          {
            body: "Today's limit for your agents is used up. Your own messages still run; other work waits until 00:00. Raise or remove the limit in Settings to run it all now.",
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a teammate's spending never holds or downgrades the owner's own work", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const queue = yield* Queue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('mate', ${orgId}, 'mate', 'Kabir', '1970-01-01T00:00:00.000Z')`;
      yield* budget.set(owner, { orgId, limits: { leadUnits: 100, workerUnits: 100 } });
      // Kabir's two turns spend more than the whole limit.
      for (const id of ["one", "two"]) {
        yield* queue.enqueue({
          _tag: "chat.message",
          orgId,
          agentId,
          eventId: KinEventId.make(id),
          receivedAt: DateTime.makeUnsafe(0),
          dedupeKey: null,
          provenance: {
            _tag: "human",
            personId: KinPersonId.make("mate"),
            memberId: KinMemberId.make("group-mate"),
          },
          chatId: KinChatId.make("owner-chat"),
          messageId: KinMessageId.make(`message-${id}`),
        });
        const wakeupId = KinWakeupId.make(`mate-${id}`);
        yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${wakeupId}, ${agentId}, 'cheap', 0, 'completed', '[]')`;
        yield* sql`UPDATE kin_events SET wakeup_id = ${wakeupId}, state = 'done' WHERE event_id = ${id}`;
        yield* budget.charge({ orgId, wakeupId, usage });
      }
      for (const priority of ["P0", "P1", "P2", "P3"] as const)
        assert.include(yield* budget.admit(orgId, priority, "owner"), {
          allowed: true,
          atLimit: false,
          remaining: 1,
        });
      assert.strictEqual(yield* budget.promptContext(orgId), "100% of today left");
      assert.include(yield* budget.admit(orgId, "P1", "teammate"), {
        allowed: false,
        heldBy: "teammates",
      });
      assert.include(yield* budget.get(orgId), {
        leadUnits: 111,
        ownerUnits: 0,
        teammateUnits: 111,
      });
      // With their own limit set, teammates spend against it instead.
      yield* budget.set(owner, {
        orgId,
        limits: { leadUnits: 100, workerUnits: 100, teammateUnits: 200 },
      });
      assert.isTrue((yield* budget.admit(orgId, "P2", "teammate")).allowed);
      // The owner's own turn is charged as the owner's: their room shrinks, Kabir's doesn't.
      const own = KinWakeupId.make("own");
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${own}, ${agentId}, 'cheap', 0, 'completed', '[]')`;
      yield* budget.charge({ orgId, wakeupId: own, usage });
      assert.include(yield* budget.get(orgId), { ownerUnits: 55.5, teammateUnits: 111 });
      assert.strictEqual((yield* budget.admit(orgId, "P3", "owner")).remaining, 44.5 / 100);
      // A co-owner's request spends as the owner's, not the teammates'.
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access) VALUES ('asha', ${orgId}, 'asha', 'Asha', '1970-01-01T00:00:00.000Z', 'co_owner')`;
      const asked = {
        _tag: "chat.message" as const,
        orgId,
        agentId,
        eventId: KinEventId.make("asha"),
        receivedAt: DateTime.makeUnsafe(0),
        dedupeKey: null,
        provenance: {
          _tag: "human" as const,
          personId: KinPersonId.make("asha"),
          memberId: KinMemberId.make("asha-direct"),
        },
        chatId: KinChatId.make("asha-chat"),
        messageId: KinMessageId.make("message-asha"),
      };
      assert.isFalse(Budget.askedByTeammate(asked, new Set(["owner", "asha"])));
      assert.isTrue(Budget.askedByTeammate(asked, new Set(["owner"])));
      yield* queue.enqueue(asked);
      const hers = KinWakeupId.make("asha-turn");
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids) VALUES (${orgId}, ${hers}, ${agentId}, 'cheap', 0, 'completed', '[]')`;
      yield* sql`UPDATE kin_events SET wakeup_id = ${hers}, state = 'done' WHERE event_id = 'asha'`;
      yield* budget.charge({ orgId, wakeupId: hers, usage });
      assert.include(yield* budget.get(orgId), { ownerUnits: 111, teammateUnits: 111 });
    }).pipe(Effect.provide(layer)),
  );
  it.effect("bills held by the limit add no line to the chat: their batch's card says it", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const queue = yield* Queue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
      yield* budget.set(owner, { orgId, limits: { leadUnits: 0, workerUnits: 0 } });
      const event = {
        _tag: "bills.read",
        orgId,
        agentId,
        eventId: KinEventId.make("bills"),
        receivedAt: DateTime.makeUnsafe(0),
        dedupeKey: null,
        provenance: { _tag: "system" },
        chatId: KinChatId.make("owner-chat"),
        batchId: "b-1",
        bills: ["a".repeat(64)],
      } as const;
      yield* queue.enqueue(event);
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids)
        VALUES (${orgId}, 'held', ${agentId}, 'cheap', 0, 'running', json_array('bills'))`;
      yield* sql`UPDATE kin_events SET wakeup_id = 'held', state = 'claimed' WHERE event_id = 'bills'`;
      const { nextReset } = yield* budget.admit(orgId, "P3", "owner");
      yield* budget.defer({
        orgId,
        agentId,
        wakeupId: KinWakeupId.make("held"),
        events: [event],
        heldBy: "org",
        nextReset,
      });
      assert.deepStrictEqual(
        yield* sql`SELECT state, budget_deferred FROM kin_events WHERE event_id = 'bills'`,
        [{ state: "queued", budget_deferred: 1 }],
      );
      // The owner's one notice of the day's limit stands; no "will pick this up" line.
      assert.deepStrictEqual(yield* sql`SELECT message_id FROM kin_messages ORDER BY message_id`, [
        { message_id: `kin-budget:${orgId}:1970-01-01` },
      ]);
    }).pipe(Effect.provide(layer)),
  );
  it.effect("a crash between holding work and saying so leaves neither, then says both once", () =>
    Effect.gen(function* () {
      yield* seed;
      const budget = yield* Budget.KinBudget;
      const queue = yield* Queue.KinEventQueue;
      const sql = yield* SqlClient.SqlClient;
      // The notice is keyed by the company's day, here UTC's, on any host.
      yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
      yield* budget.set(owner, { orgId, limits: { leadUnits: 0, workerUnits: 0 } });
      const event = {
        _tag: "chat.message",
        orgId,
        agentId,
        eventId: KinEventId.make("asked"),
        receivedAt: DateTime.makeUnsafe(0),
        dedupeKey: null,
        provenance: {
          _tag: "human",
          personId: KinPersonId.make("owner"),
          memberId: KinMemberId.make("owner-member"),
        },
        chatId: KinChatId.make("owner-chat"),
        messageId: KinMessageId.make("message-asked"),
      } as const;
      yield* queue.enqueue(event);
      yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids)
        VALUES (${orgId}, 'held', ${agentId}, 'cheap', 0, 'running', json_array('asked'))`;
      yield* sql`UPDATE kin_events SET wakeup_id = 'held', state = 'claimed' WHERE event_id = 'asked'`;
      const { nextReset } = yield* budget.admit(orgId, "P3", "owner");
      const defer = budget.defer({
        orgId,
        agentId,
        wakeupId: KinWakeupId.make("held"),
        events: [event],
        heldBy: "org",
        nextReset,
      });
      // The process dies as the owner's notice is written, after the hold and the asker's line.
      yield* sql`CREATE TRIGGER crash BEFORE INSERT ON kin_messages
        WHEN NEW.message_id LIKE 'kin-budget%' BEGIN SELECT RAISE(ABORT, 'crash'); END`;
      yield* defer.pipe(Effect.flip);
      assert.deepStrictEqual(
        yield* sql`SELECT state, budget_deferred FROM kin_events WHERE event_id = 'asked'`,
        [{ state: "claimed", budget_deferred: 0 }],
      );
      assert.deepStrictEqual(yield* sql`SELECT message_id FROM kin_messages`, []);
      assert.deepStrictEqual(yield* sql`SELECT exhausted_notified_at FROM kin_budget`, [
        { exhausted_notified_at: null },
      ]);
      // The claim is still the running wake-up's, so its next pass holds it again, and says so.
      yield* sql`DROP TRIGGER crash`;
      yield* defer;
      yield* defer;
      assert.deepStrictEqual(
        yield* sql`SELECT state, budget_deferred FROM kin_events WHERE event_id = 'asked'`,
        [{ state: "queued", budget_deferred: 1 }],
      );
      assert.deepStrictEqual(yield* sql`SELECT message_id FROM kin_messages ORDER BY message_id`, [
        { message_id: `kin-budget:${orgId}:1970-01-01` },
        { message_id: "kin-waiting:held:owner-chat" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT exhausted_notified_at FROM kin_budget`, [
        { exhausted_notified_at: 0 },
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

const planRoute = {
  instanceId: ProviderInstanceId.make("lead-claude"),
  model: "claude-sonnet-4-6",
};
const planCheckedAt = "2026-12-04T12:00:00.000Z";
const planNow = Date.parse(planCheckedAt);
const planLayer = layer.pipe(withFixtureClock(planNow));
const planReset = "2026-12-07T14:00:00Z";
const planReading: ServerProviderUsageLimits = {
  checkedAt: planCheckedAt,
  windows: [
    { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 80, resetsAt: planReset },
  ],
};
const planSnapshot: ServerProvider = {
  instanceId: planRoute.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", email: "first@example.invalid" },
  checkedAt: planCheckedAt,
  models: [],
  skills: [],
  slashCommands: [],
};
const planSetup = Effect.gen(function* () {
  yield* seed;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'America/New_York', '09:00', '18:00', '02:00', 0, 1, '10:00', '{}')`;
  const snapshots = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
  const registry = Layer.mock(ProviderRegistry)({ getProviders: Ref.get(snapshots) });
  const charge = Effect.fn("test.chargeLeadPlan")(function* (id: string, route = planRoute) {
    const wakeupId = KinWakeupId.make(id);
    yield* sql`INSERT INTO kin_wakeups (org_id, wakeup_id, agent_id, model, started_at, status, event_ids)
      VALUES (${orgId}, ${wakeupId}, ${agentId}, 'not-the-run-model', ${planNow}, 'completed', '[]')`;
    yield* (yield* Budget.KinBudget).charge({ orgId, wakeupId, usage, planRoute: route });
  });
  return {
    registry,
    charge,
    set: (snapshot: ServerProvider) =>
      Ref.set(snapshots, [
        {
          ...planSnapshot,
          instanceId: ProviderInstanceId.make("claudeAgent"),
          usageLimits: planReading,
        },
        snapshot,
      ]),
    notices: sql<{ body: string; chat_id: string; author_kind: string; when_json: string | null }>`
      SELECT body, chat_id, author_kind, when_json FROM kin_messages WHERE org_id = ${orgId} ORDER BY seq`,
  };
});

describe("KinBudget provider plan notices", () => {
  it.effect.each([50, "off"] as const)(
    "uses the plan warning setting %s independently of daily limits",
    (threshold) =>
      Effect.gen(function* () {
        const { charge, registry, set, notices } = yield* planSetup;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_company_settings (org_id, settings_json, rev)
          VALUES (${orgId}, ${JSON.stringify({ planWarnAtPercent: threshold })}, 1)`;
        for (const usedPercent of threshold === "off" ? [49, 100] : [49, 50]) {
          yield* set({
            ...planSnapshot,
            usageLimits: {
              ...planReading,
              windows: [{ ...planReading.windows[0]!, usedPercent }],
            },
          });
          yield* charge(`plan-${usedPercent}`).pipe(Effect.provide(registry));
          const messages = yield* notices;
          assert.deepStrictEqual(
            messages.map(({ body }) => body),
            usedPercent === 50
              ? ["Claude has used 50% of this week's plan. It resets Mon 7 Dec, 09:00."]
              : [],
          );
        }
        assert.lengthOf(yield* sql`SELECT 1 FROM kin_budget_charges WHERE org_id = ${orgId}`, 2);
      }).pipe(Effect.provide(layer.pipe(withFixtureClock(planNow)))),
  );

  it.effect(
    "warns at 80% without daily limits and keeps the mark across a restart and chat clear",
    () =>
      Effect.gen(function* () {
        const { charge, registry, set, notices } = yield* planSetup;
        const post = (id: string) => charge(id).pipe(Effect.provide(registry));
        const reading = (usedPercent: number, resetsAt = planReset): ServerProvider => ({
          ...planSnapshot,
          usageLimits: {
            ...planReading,
            windows: [{ ...planReading.windows[0]!, usedPercent, resetsAt }],
          },
        });
        yield* set(reading(79));
        yield* post("below");
        assert.isEmpty(yield* notices);
        yield* set(reading(80, "2026-12-07T13:59:59.800Z"));
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER refuse_plan_mark BEFORE INSERT ON kin_provider_plan_notices
          BEGIN SELECT RAISE(ABORT, 'notice ledger write failed'); END`;
        yield* post("failed-mark");
        assert.isEmpty(yield* notices);
        assert.strictEqual((yield* (yield* Budget.KinBudget).get(orgId)).leadUnits, 111);
        yield* sql`DROP TRIGGER refuse_plan_mark`;
        const nearReset = Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([reading(80, planReset)]),
        });
        const budget = yield* Budget.KinBudget;
        const withTransaction = sql.withTransaction;
        const raceBeforeWrite: typeof withTransaction = (write) =>
          post("at-concurrent").pipe(
            Effect.provideService(Budget.KinBudget, budget),
            Effect.orDie,
            Effect.andThen(withTransaction(write)),
          );
        {
          using transactions = vi.spyOn(sql, "withTransaction");
          transactions
            .mockImplementationOnce(withTransaction)
            .mockImplementationOnce(raceBeforeWrite);
          yield* charge("at").pipe(Effect.provide(nearReset));
        }
        assert.deepStrictEqual(
          yield* sql`SELECT wakeup_id FROM kin_budget_charges WHERE org_id = ${orgId} ORDER BY wakeup_id`,
          ["at", "at-concurrent", "below", "failed-mark"].map((wakeup_id) => ({ wakeup_id })),
        );
        assert.deepStrictEqual(yield* notices, [
          {
            body: "Claude has used 80% of this week's plan. It resets Mon 7 Dec, 09:00.",
            chat_id: "owner-chat",
            author_kind: "system",
            when_json: JSON.stringify({
              at: "2026-12-07T14:00:00.000Z",
              zone: "America/New_York",
              text: "Mon 7 Dec, 09:00",
            }),
          },
        ]);
        assert.deepStrictEqual(yield* sql`SELECT reset_minute FROM kin_provider_plan_notices`, [
          { reset_minute: Date.parse(planReset) / 60_000 },
        ]);
        yield* set(reading(91, planReset));
        {
          using transactions = vi.spyOn(sql, "withTransaction");
          yield* post("across-minute");
          assert.strictEqual(transactions.mock.calls.length, 1);
        }
        assert.lengthOf(yield* notices, 1);
        yield* post("after-restart").pipe(Effect.provide(Layer.fresh(Budget.layer)));
        assert.lengthOf(yield* notices, 1);
        const repo = yield* Chat.KinChatRepository;
        yield* repo.clearChat({
          orgId,
          chatId: KinChatId.make("owner-chat"),
          clearedAt: planCheckedAt,
          clearedAtMs: planNow,
        });
        assert.isEmpty(yield* notices);
        yield* post("after-clear");
        assert.isEmpty(yield* notices);
        const next = reading(94.9, "2026-12-14T14:00:00Z");
        yield* set(next);
        yield* post("new-reset");
        assert.lengthOf(yield* notices, 1);
        assert.lengthOf(yield* sql`SELECT 1 FROM kin_provider_plan_notices`, 2);
        yield* set({ ...next, auth: { status: "authenticated", email: "second@example.invalid" } });
        yield* post("new-account");
        assert.deepStrictEqual(
          (yield* notices).map(({ body }) => body),
          [
            "Claude has used 94% of this week's plan. It resets Mon 14 Dec, 09:00.",
            "Claude has used 94% of this week's plan. It resets Mon 14 Dec, 09:00.",
          ],
        );
      }).pipe(Effect.provide(planLayer)),
  );

  it.effect("keeps a successful charge when the plan warning dies", () =>
    Effect.gen(function* () {
      const { charge, notices } = yield* planSetup;
      const brokenRegistry = Layer.mock(ProviderRegistry)({
        getProviders: Effect.die("fixture warning defect"),
      });
      yield* charge("warning-defect").pipe(Effect.provide(brokenRegistry));
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT wakeup_id, units FROM kin_budget_charges WHERE org_id = ${orgId}`,
        [{ wakeup_id: "warning-defect", units: 55.5 }],
      );
      assert.isEmpty(yield* notices);
    }).pipe(Effect.provide(planLayer)),
  );

  it.effect("propagates an interrupted plan warning without logging a failed post", () =>
    Effect.gen(function* () {
      const { charge } = yield* planSetup;
      const cause = Cause.interrupt();
      const registry = Layer.mock(ProviderRegistry)({ getProviders: Effect.failCause(cause) });
      const warnings: string[] = [];
      const logger = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(String(message));
        }),
      ]);
      const exit = yield* charge("warning-interrupt").pipe(
        Effect.provide(Layer.mergeAll(registry, logger)),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.isEmpty(warnings);
    }).pipe(Effect.provide(planLayer)),
  );

  it.effect(
    "skips unusable readings and unrelated scopes, but warns on an applicable monthly reading",
    () =>
      Effect.gen(function* () {
        const { charge, registry, set, notices } = yield* planSetup;
        const window = planReading.windows[0]!;
        const warned: string[] = [];
        for (const [id, snapshot, model] of [
          ["missing", planSnapshot],
          [
            "unavailable",
            {
              ...planSnapshot,
              usageLimits: { ...planReading, unavailable: { reason: "probeFailed" } },
            },
          ],
          [
            "stale",
            {
              ...planSnapshot,
              usageLimits: { ...planReading, checkedAt: "2026-12-03T11:00:00.000Z" },
            },
          ],
          [
            "stale-fingerprint",
            {
              ...planSnapshot,
              usageLimits: {
                ...planReading,
                checkedAt: "2026-12-03T11:00:00.000Z",
                credentialFingerprint: "fixture-credential-fingerprint",
              },
            },
          ],
          [
            "23-hour-old",
            {
              ...planSnapshot,
              usageLimits: {
                ...planReading,
                checkedAt: "2026-12-03T13:00:00.000Z",
                windows: [{ ...window, usedPercent: 85 }],
              },
            },
          ],
          [
            "future-reading",
            {
              ...planSnapshot,
              usageLimits: { ...planReading, checkedAt: "2026-12-04T12:00:00.001Z" },
            },
          ],
          [
            "identity",
            { ...planSnapshot, usageLimits: planReading, auth: { status: "authenticated" } },
          ],
          [
            "seat-based-credits",
            {
              ...planSnapshot,
              driver: ProviderDriverKind.make("codex"),
              usageLimits: {
                ...planReading,
                windows: [
                  { ...window, id: "primary", usedPercent: 30 },
                  { ...window, id: "individual", kind: "monthly", usedPercent: 85 },
                ],
              },
            },
          ],
          ...(
            [
              ["cursor-auto-own-pool", "auto", 90, 10, 40],
              ["cursor-composer-own-pool", "composer-1", 90, 10, 40],
              ["cursor-grok-own-pool", "grok", 90, 10, 40],
              ["cursor-auto-other-models", "auto", 30, 100, 40],
              ["cursor-non-auto-other-models", "claude-sonnet-4-6", 10, 90, 40],
              ["cursor-non-auto-own-pool", "claude-sonnet-4-6", 100, 10, 40],
              ["cursor-auto-total", "auto", 10, 10, 90],
              ["cursor-non-auto-total", "claude-sonnet-4-6", 10, 10, 90],
            ] as const
          ).map(
            ([id, model, auto, api, total]) =>
              [
                id,
                {
                  ...planSnapshot,
                  driver: ProviderDriverKind.make("cursor"),
                  usageLimits: {
                    ...planReading,
                    credentialFingerprint: id,
                    windows: [
                      { ...window, id: "autoPercentUsed", kind: "monthly", usedPercent: auto },
                      { ...window, id: "apiPercentUsed", kind: "monthly", usedPercent: api },
                      { ...window, id: "totalPercentUsed", kind: "monthly", usedPercent: total },
                    ],
                  },
                },
                model,
              ] as const,
          ),
          ...(
            [
              ["session", { ...window, kind: "session" }],
              ["unknown", { ...window, kind: "other" }],
              ["no-reset", { ...window, resetsAt: undefined }],
              ["expired", { ...window, resetsAt: planCheckedAt }],
              ["other-model", { ...window, modelIds: ["claude-opus-4-6"] }],
              ["other-family", { ...window, id: "seven_day_opus" }],
            ] as const
          ).map(
            ([id, window]) =>
              [
                id,
                { ...planSnapshot, usageLimits: { ...planReading, windows: [window] } },
              ] as const,
          ),
        ] as const) {
          yield* set(snapshot);
          yield* charge(id, { ...planRoute, model: model ?? planRoute.model }).pipe(
            Effect.provide(registry),
          );
          if ((yield* notices).length > warned.length) warned.push(id);
        }
        assert.deepStrictEqual(warned, [
          "23-hour-old",
          "cursor-auto-own-pool",
          "cursor-composer-own-pool",
          "cursor-grok-own-pool",
          "cursor-non-auto-other-models",
          "cursor-auto-total",
          "cursor-non-auto-total",
        ]);
        yield* set({
          ...planSnapshot,
          usageLimits: {
            ...planReading,
            checkedAt: "2026-12-03T12:00:00.000Z",
            windows: [
              { ...window, kind: "monthly", usedPercent: 88.7, modelIds: [planRoute.model] },
            ],
          },
        });
        yield* Effect.flatMap(Budget.KinBudget, (budget) =>
          budget.chargeDream({
            orgId,
            threadId: ThreadId.make("plan-dream"),
            usage,
            planRoute,
          }),
        ).pipe(Effect.provide(registry));
        assert.deepStrictEqual(
          (yield* notices).slice(warned.length).map(({ body }) => body),
          ["Claude has used 88% of this month's plan. It resets Mon 7 Dec, 09:00."],
        );
      }).pipe(Effect.provide(planLayer)),
  );
});
