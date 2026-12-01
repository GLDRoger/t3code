import { assert, it } from "@effect/vitest";
import {
  KinAgentId,
  KinChatId,
  KinMemoryItemId,
  KinPersonId,
  type KinBrief,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { KinIdentity } from "../chat/KinIdentity.ts";
import { leadProjectId } from "../lead/leadProject.ts";
import * as KinSchedules from "../triggers/kinSchedules.ts";
import { nativeScheduler } from "../triggers/kinSchedules.testkit.ts";
import { addLead, fixture, orgId, seed } from "../triggers/routines.testkit.ts";
import * as CheckIns from "./checkIns.ts";

const dispatch = KinAgentId.make("lead-a");
const stock = KinAgentId.make("stock");
const owner = [{ _tag: "person", orgId, personId: KinPersonId.make("owner-a") }] as const;
const fixtureLayer = () =>
  KinSchedules.layer.pipe(
    Layer.provideMerge(
      nativeScheduler(
        orgId,
        dispatch,
        { launches: [], sends: [] },
        new Map(),
        new Set([leadProjectId(orgId, dispatch), leadProjectId(orgId, stock)]),
      ),
    ),
    Layer.provideMerge(fixture()),
    Layer.provideMerge(
      Layer.mock(KinIdentity)({
        owner: owner[0],
        isAgentThread: () => false,
        isLeadThread: () => false,
      }),
    ),
  );

it.effect(
  "stored check-in choices survive old forms; links clear on reassignment or removal",
  () => {
    const layer = fixtureLayer();
    return Effect.gen(function* () {
      yield* seed();
      const sql = yield* SqlClient.SqlClient;
      yield* addLead(orgId, stock, "finance", "2026-11-08T00:00:00.000Z");
      yield* sql`UPDATE kin_leads SET models_json = '{"instanceId":"claude","model":"invented-model"}'
      WHERE org_id = ${orgId}`;
      yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'UTC', '08:30', '18:30',
      '03:00', 0, 1, '09:00', '[]')`;
      const save = (input: Omit<Parameters<typeof CheckIns.save>[1], "orgId" | "days" | "what">) =>
        CheckIns.save(owner, { orgId, days: [1], what: "Check stock.", ...input });
      const create = Effect.fn("test.createCheckIn")(function* (input: Parameters<typeof save>[0]) {
        yield* TestClock.adjust(1);
        const list = yield* save(input);
        return list.checkIns.find((row) => row.title === input.title)!;
      });
      const earlier = yield* create({
        agentId: dispatch,
        title: "Dispatch ahead",
        at: "08:00",
        brings: "day_ahead",
      });
      const later = yield* create({
        agentId: dispatch,
        title: "Stock ahead",
        at: "09:00",
        brings: "day_ahead",
      });
      const close = yield* create({
        agentId: dispatch,
        title: "Dispatch close",
        at: "16:00",
        brings: "day_done",
      });
      const news = yield* create({ agentId: dispatch, title: "New orders", at: "13:00" });
      const numbers = yield* create({
        agentId: dispatch,
        title: "Stock check",
        at: "09:30",
        brings: "news",
        weekNumbers: true,
        whenQuiet: "send",
        covers: later.scheduleId,
      });
      const saved = yield* save({
        agentId: dispatch,
        title: "Stock check",
        at: "10:00",
        scheduleId: numbers.scheduleId,
      });
      assert.include(
        saved.checkIns.find((row) => row.scheduleId === numbers.scheduleId),
        {
          brings: "news",
          weekNumbers: true,
          whenQuiet: "send",
          covers: later.scheduleId,
        },
      );
      assert.deepInclude(
        saved.checkIns.find((row) => row.scheduleId === later.scheduleId),
        {
          coveredBy: { scheduleId: numbers.scheduleId, title: "Stock check" },
        },
      );
      const list: ReadonlyArray<KinBrief> = (yield* CheckIns.briefs(owner, orgId)).briefs;
      assert.deepStrictEqual(
        list.map(({ scheduleId, title, kind }) => [scheduleId, title, kind]),
        [
          [earlier.scheduleId, earlier.title, "morning"],
          [later.scheduleId, later.title, "morning"],
          [news.scheduleId, news.title, "afternoon"],
          [close.scheduleId, close.title, "evening"],
        ],
      );
      const changed = yield* CheckIns.saveBrief(owner, {
        orgId,
        kind: "morning",
        at: "08:30",
        days: [1],
        on: false,
      });
      assert.include(
        changed.briefs.find((row: KinBrief) => row.scheduleId === earlier.scheduleId),
        { at: "08:30", on: false },
      );
      assert.include(
        changed.briefs.find((row: KinBrief) => row.scheduleId === later.scheduleId),
        { at: "09:00", on: true },
      );
      const exact = yield* CheckIns.saveBrief(owner, {
        orgId,
        kind: "evening",
        scheduleId: later.scheduleId,
        at: "09:15",
        days: [1],
        on: true,
      });
      assert.include(
        exact.briefs.find((row: KinBrief) => row.scheduleId === later.scheduleId),
        { at: "09:15", kind: "morning" },
      );
      const mayNotCover = "A check-in can cover one other check-in of the same agent.";
      for (const [from, to] of [
        [news, news],
        [news, later],
        [news, numbers],
        [later, close],
        [news, { scheduleId: KinMemoryItemId.make("missing") }],
      ] as const) {
        const error = yield* save({ ...from, covers: to.scheduleId }).pipe(Effect.flip);
        assert.strictEqual(error.message, mayNotCover);
      }
      const act = (
        scheduleId: KinMemoryItemId,
        action: Parameters<typeof CheckIns.act>[1]["action"],
      ) => CheckIns.act(owner, { orgId, scheduleId, action });
      assert.deepInclude(
        (yield* act(numbers.scheduleId, "numbers_on")).checkIns.find(
          (row) => row.scheduleId === numbers.scheduleId,
        ),
        { numbers: ["pipeline"] },
      );
      assert.strictEqual(
        (yield* act(earlier.scheduleId, "numbers_on").pipe(Effect.flip)).message,
        "Only a check-in that adds the week's numbers has the pipeline.",
      );
      yield* sql`UPDATE kin_agents SET retired_at = '2026-11-10T00:00:00.000Z'
      WHERE org_id = ${orgId} AND agent_id = ${dispatch}`;
      assert.strictEqual(
        (yield* act(later.scheduleId, "turn_on").pipe(Effect.flip)).message,
        "Its agent was removed. Pick another agent first.",
      );
      assert.include(
        (yield* CheckIns.list(owner, orgId)).checkIns.find(
          (row) => row.scheduleId === later.scheduleId,
        ),
        { agentGone: true },
      );
      yield* save({ ...later, agentId: stock });
      assert.include(yield* KinSchedules.readSchedule(sql, orgId, later.scheduleId), {
        agentId: stock,
        chatId: KinChatId.make("chat-stock"),
        brings: "day_ahead",
      });
      assert.include(yield* KinSchedules.readSchedule(sql, orgId, numbers.scheduleId), {
        covers: null,
      });
      const another = yield* create({
        agentId: stock,
        title: "Stock numbers",
        at: "15:00",
        weekNumbers: true,
        covers: later.scheduleId,
      });
      yield* act(later.scheduleId, "remove");
      assert.include(yield* KinSchedules.readSchedule(sql, orgId, another.scheduleId), {
        covers: null,
      });
    }).pipe(Effect.provide(layer));
  },
);
