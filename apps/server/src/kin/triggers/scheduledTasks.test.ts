import * as NodeUtil from "node:util";
import * as Handler from "../handler/KinHandler.ts";
import * as DeferralFlow from "./deferralFlow.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type KinCheckIn,
  CommandId,
  KinChatId,
  KinConnectionId,
  ProjectId,
  ProviderInstanceId,
  KinMessageId,
  KinPersonId,
  KinScheduledTaskCard,
  KinWidgetId,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Chat from "../chat/KinChatService.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinConnections } from "../connections/ConnectionsService.ts";
import * as CheckIns from "../pulse/checkIns.ts";
import { followOwnerZone, onHostClock, seedCheckIns } from "../pulse/checkInSeeds.ts";
import { weeklyPipelineOf } from "../work/dealStages.ts";
import { checkInIndex } from "../pulse/prompt.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as Budget from "../lead/KinBudget.ts";
import * as LeadDelivery from "../lead/LeadDelivery.ts";
import * as RoutineContent from "../lead/RoutineContent.ts";
import { leadWakeup } from "../lead/LeadDelivery.testkit.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as TriggerScheduler from "./KinTriggerScheduler.ts";
import * as TriggerService from "./KinTriggerService.ts";
import * as Retirement from "../lead/Retirement.ts";
import { iso } from "../dayText.ts";
import { DAY_MS, MINUTE_MS } from "../durations.ts";
import { dayIn } from "../work/money.ts";
import { withFixtureClock } from "../fixtureClock.testkit.ts";
import { addLead, fixture, item, orgId, seed } from "./routines.testkit.ts";
import * as ScheduledTasks from "./scheduledTasks.ts";
import * as KinSchedules from "./kinSchedules.ts";
import { nativeScheduler } from "./kinSchedules.testkit.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as HostCare from "../host/KinHostCare.ts";
import { KinHostCare } from "../host/KinHostCare.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerConfig from "../../config.ts";
import { KinAgentId, KinEventId, KinMemoryItemId } from "@t3tools/contracts";

const decodeCard = Schema.decodeUnknownSync(KinScheduledTaskCard);
const task: MemoryItemHead = item("sch-prs", {
  kind: "deferral",
  path: "deferrals/sch-prs.md",
  title: "Open PRs digest",
  what: "List the open PRs on acme/api and who is blocking each one.",
  every: { at: "08:00", days: [1, 2, 3, 4, 5] },
  chat: KinChatId.make("chat-a"),
  links: [],
});
// Mon 9 Nov 14:30 in Kolkata; the next weekday 8:00 there is Tue 10 Nov, 02:30 UTC.
const start = Date.parse("2026-11-09T09:00:00.000Z");
const tuesday = Date.parse("2026-11-10T02:30:00.000Z");
const wednesday = Date.parse("2026-11-11T02:30:00.000Z");
const owner = { _tag: "person", orgId, personId: KinPersonId.make("owner-a") } as const;
const identity = Layer.mock(KinIdentity)({
  owner,
  isAgentThread: () => false,
  isLeadThread: () => false,
});

/** Kin's consumer over the real native scheduler; `recorded` holds what would be bare threads. */
const harness = (
  projects?: Set<string>,
  services:
    | Layer.Layer<never>
    | Layer.Layer<KinHostCare>
    | Layer.Layer<RoutineContent.KinRoutineContent | KinConnections> = Layer.empty,
  inboxFields?: Parameters<typeof nativeScheduler>[5],
) => {
  const recorded = {
    launches: [] as ThreadLaunchService.ThreadLaunchInput[],
    sends: [] as string[],
  };
  const workers = new Map<string, Effect.Effect<void>>();
  const kinTicks = new Map<string, Effect.Effect<void>>();
  const layer = ScheduledTasks.layer.pipe(
    Layer.provideMerge(Handler.layer),
    Layer.provideMerge(DeferralFlow.layer),
    Layer.provideMerge(TriggerService.layer),
    Layer.provideMerge(LeadDelivery.layer),
    Layer.provideMerge(Budget.layer.pipe(Layer.provide(MemoryCache.layer))),
    Layer.provideMerge(nativeScheduler(orgId, "lead-a", recorded, workers, projects, inboxFields)),
    Layer.provideMerge(
      fixture([task], {
        register: Effect.fn("test.registerTick")(function* <E, R>(
          name: string,
          work: Effect.Effect<void, E, R>,
        ) {
          const context = yield* Effect.context<R>();
          kinTicks.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
        }),
      }),
    ),
    Layer.provideMerge(services),
    withFixtureClock(start),
  );
  return { recorded, workers, kinTicks, layer };
};
const layer = harness().layer;

const setup = Effect.fn("test.scheduledSetup")(function* () {
  yield* seed();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'Asia/Kolkata', '08:30', '18:30', '03:00', 0, 1, '09:00', '{"from":"21:00","to":"08:00"}')`;
  yield* TestClock.setTime(start);
  yield* (yield* TriggerService.KinTriggerService).syncItem(task);
});

const tick = Effect.fn("test.scheduledTick")(function* (at: number) {
  yield* TestClock.setTime(at);
  yield* (yield* TriggerScheduler.KinTriggerScheduler).runDue();
  yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
  yield* (yield* Handler.KinHandler).drain(orgId);
});

const card = Effect.fn("test.scheduledCard")(function* () {
  const repo = yield* Repository.KinChatRepository;
  const widgetId = ScheduledTasks.scheduledTaskWidgetId(orgId, "sch-prs");
  const widget = Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId }));
  return { widget, state: decodeCard(widget.state) };
});

const runs = Effect.fn("test.scheduledRuns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ eventId: string; agentId: string; itemId: string }>`SELECT
      event_id AS "eventId", agent_id AS "agentId",
      json_extract(json, '$.subject.itemId') AS "itemId"
    FROM kin_events WHERE org_id = ${orgId} AND tag = 'deferral.due'
      AND json_extract(json, '$.subject.type') = 'scheduled_task' ORDER BY received_at, event_id`;
});

it.effect("a scheduled task wakes the lead at its time and its card records the run", () =>
  Effect.gen(function* () {
    yield* setup();
    const before = yield* card();
    assert.equal(before.widget.chatId, "chat-a");
    assert.include(before.state, { status: "active", nextRunAt: "2026-11-10T02:30:00.000Z" });
    assert.isNull(before.state.lastRun);

    yield* tick(tuesday - 60_000);
    assert.lengthOf(yield* runs(), 0);
    yield* tick(tuesday);
    const [run] = yield* runs();
    assert.include(run, { agentId: "lead-a", itemId: "sch-prs" });
    assert.equal((yield* card()).state.lastRun?.status, "running");

    const messageId = yield* leadWakeup({
      orgId,
      eventId: run!.eventId,
      chatId: "chat-a",
      body: "Three PRs are open on acme/api. #41 waits on Bob's review.",
    });
    yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
    const after = (yield* card()).state;
    assert.deepEqual(after.lastRun, {
      at: "2026-11-10T02:30:00.000Z",
      status: "posted",
      note: "Three PRs are open on acme/api. #41 waits on Bob's review.",
      messageId: KinMessageId.make(messageId!),
    });
    assert.equal(after.nextRunAt, "2026-11-11T02:30:00.000Z");

    // The next run finds nothing worth telling: the lead ends its turn without a message.
    yield* tick(wednesday);
    const [, quiet] = yield* runs();
    yield* leadWakeup({ orgId, eventId: quiet!.eventId, chatId: "chat-a" });
    yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
    assert.deepEqual((yield* card()).state.lastRun, {
      at: "2026-11-11T02:30:00.000Z",
      status: "skipped",
      note: "nothing to report.",
    });
    const sql = yield* SqlClient.SqlClient;
    const said = yield* sql<{ body: string }>`SELECT body FROM kin_messages
      WHERE org_id = ${orgId} AND chat_id = 'chat-a' AND created_at > ${after.lastRun!.at}
      ORDER BY seq`;
    assert.deepStrictEqual(
      said.map((row) => row.body),
      ["Three PRs are open on acme/api. #41 waits on Bob's review."],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a run whose time passes while Kin's computer is in trouble says why once, ringing no one again",
  () => {
    const refreshed: Array<string> = [];
    const care = Layer.mock(KinHostCare)({
      host: true,
      causeFor: () => Effect.succeed({ cause: "signin" as const, told: true }),
      refresh: (org) => Effect.sync(() => void refreshed.push(org)),
    });
    return Effect.gen(function* () {
      yield* setup();
      yield* tick(tuesday);
      assert.lengthOf(yield* runs(), 1);
      // Signed out the whole time: the run's wait passes before any turn could start.
      yield* TestClock.setTime(tuesday + LeadDelivery.DELIVERY_DEADLINE_MS.scheduled_task + 1);
      yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
      const sql = yield* SqlClient.SqlClient;
      const said = yield* sql<{
        body: string;
        silent: number;
      }>`SELECT body, silent FROM kin_messages
      WHERE org_id = ${orgId} AND chat_id = 'chat-a' AND message_id LIKE 'kin-run-failed:%'`;
      assert.deepStrictEqual(said, [
        {
          body: '"Open PRs digest" didn\'t run: its AI account is signed out.',
          silent: 1,
        },
      ]);
      assert.deepStrictEqual(refreshed, [orgId]);
      yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_messages WHERE message_id LIKE 'kin-run-failed:%'`,
        1,
      );
    }).pipe(Effect.provide(harness(undefined, care).layer));
  },
);

it.effect(
  "a run held by a trouble says on its card that it waits, and why, until it is let go",
  () => {
    // Nothing on this computer runs a command: it isn't a Kin host.
    const runner = Layer.succeed(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({ run: () => Effect.die("no commands here") }),
    );
    const care = HostCare.layerWithoutRunner.pipe(
      Layer.provide(runner),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-scheduled-held-" })),
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      yield* setup();
      yield* tick(tuesday);
      const [run] = yield* runs();
      assert.include((yield* card()).state.lastRun, { status: "running" });
      const hostCare = yield* KinHostCare;
      yield* hostCare.failed({
        orgId,
        agentId: KinAgentId.make(run!.agentId),
        cause: "signin",
        eventIds: [KinEventId.make(run!.eventId)],
      });
      assert.deepInclude((yield* card()).state.lastRun, {
        status: "running",
        note: "its AI account is signed out",
      });
      // The agent works again: its held run is let go, and the card no longer says it waits.
      yield* hostCare.succeeded(orgId, KinAgentId.make(run!.agentId));
      assert.notProperty((yield* card()).state.lastRun, "note");
    }).pipe(Effect.provide(care.pipe(Layer.provideMerge(harness().layer))));
  },
);

it.effect("Pause stops scheduled runs until Resume", () =>
  Effect.gen(function* () {
    yield* setup();
    const chat = yield* Chat.KinChatService;
    const tap = Effect.fn("test.scheduledTap")(function* (actionId: string) {
      const { widget } = yield* card();
      return yield* chat.act(owner, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId,
        value: "sch-prs",
        clientActionId: `${actionId}-sch-prs`,
      });
    });

    yield* tap("pause");
    assert.include((yield* card()).state, { status: "paused", nextRunAt: null });
    yield* tick(tuesday);
    yield* tick(wednesday);
    assert.lengthOf(yield* runs(), 0);

    yield* tap("resume");
    const resumed = (yield* card()).state;
    assert.include(resumed, { status: "active", nextRunAt: "2026-11-12T02:30:00.000Z" });
    yield* tick(Date.parse(resumed.nextRunAt!));
    assert.lengthOf(yield* runs(), 1);
  }).pipe(Effect.provide(layer)),
);

/** Retiring and restoring an agent as `KinLeadProvision` commits them, after-commit work aside. */
const retirement = (agentId: string, at: number, retired: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const agent = KinAgentId.make(agentId);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const retiredAt = retired ? DateTime.formatIso(DateTime.makeUnsafe(at)) : null;
        const [was] = yield* sql<{ retiredAt: string }>`SELECT retired_at AS "retiredAt"
          FROM kin_agents WHERE agent_id = ${agentId}`;
        yield* sql`UPDATE kin_agents SET retired_at = ${retiredAt} WHERE agent_id = ${agentId}`;
        if (retired)
          yield* Retirement.retire(
            { orgId, agentId: agent, retiredAt: retiredAt!, now: at },
            {
              closeReplaced: () => Effect.void,
              notice: () => Effect.die("unused"),
              dismissArrival: () => Effect.die("No arrival note"),
            },
          );
        else
          yield* Retirement.restore({ orgId, agentId: agent, retiredAt: was!.retiredAt, now: at });
      }),
    );
  });

it.effect(
  "a fire already waiting when its chat's only agent retires waits for the restore, then runs once there",
  () =>
    Effect.gen(function* () {
      yield* setup();
      // Another live agent, in a chat of its own: it must not answer the retired one's timer.
      yield* addLead(orgId, "lead-growth", "growth", "2026-11-09T00:00:00.000Z");
      const tasks = yield* Handler.KinHandler;
      yield* TestClock.setTime(tuesday);
      yield* (yield* TriggerScheduler.KinTriggerScheduler).runDue();
      yield* retirement("lead-a", tuesday, true);
      yield* tasks.drain(orgId);
      yield* tasks.drain(orgId);
      assert.lengthOf(yield* runs(), 0);
      assert.isNull((yield* card()).state.lastRun);

      yield* TestClock.adjust("1 minute");
      yield* retirement("lead-a", tuesday + 60_000, false);
      yield* tasks.drain(orgId);
      yield* tasks.drain(orgId);
      const delivered = yield* runs();
      assert.lengthOf(delivered, 1);
      assert.include(delivered[0], { agentId: "lead-a", itemId: "sch-prs" });
      assert.equal((yield* card()).widget.chatId, "chat-a");
      assert.equal((yield* card()).state.lastRun?.status, "running");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a fire held by retirement past the lateness limit is skipped on restore, with one notice in its chat",
  () =>
    Effect.gen(function* () {
      yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const tasks = yield* Handler.KinHandler;
      yield* TestClock.setTime(tuesday);
      yield* (yield* TriggerScheduler.KinTriggerScheduler).runDue();
      yield* retirement("lead-a", tuesday, true);
      yield* tasks.drain(orgId);
      yield* TestClock.adjust("3 hours");
      yield* retirement("lead-a", tuesday + 3 * 60 * 60_000, false);
      yield* tasks.drain(orgId);
      yield* tasks.drain(orgId);
      assert.lengthOf(yield* runs(), 0);
      const notices = yield* sql<{ chatId: string; body: string }>`SELECT chat_id AS "chatId", body
        FROM kin_messages WHERE org_id = ${orgId} AND kind = 'system' AND body LIKE 'Skipped %'
        ORDER BY seq`;
      assert.deepStrictEqual(notices, [
        {
          chatId: "chat-a",
          body: 'Skipped "Open PRs digest": it was due too long ago to run now.',
        },
      ]);
      assert.equal((yield* card()).state.lastRun?.status, "skipped");
      assert.deepStrictEqual(
        yield* sql`SELECT 1 FROM kin_trigger_inbox WHERE org_id = ${orgId} AND consumed_at IS NULL`,
        [],
      );
      const [fire] = yield* sql<{ fireId: string }>`SELECT fire_id AS "fireId"
        FROM kin_trigger_inbox WHERE org_id = ${orgId} ORDER BY fire_id`;
      assert.deepStrictEqual(
        yield* sql`SELECT kind, ref, reason, at FROM kin_offline_skips ORDER BY ref`,
        [
          {
            kind: "scheduled",
            ref: fire?.fireId,
            reason: "time_passed",
            at: Number(fire?.fireId.split(":").at(-1)),
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
);

// Native schedules: the task is T3's, its kin_schedules row the authority for each run.
const scheduleId = KinMemoryItemId.make("sch-native");
const taskId = KinSchedules.scheduleTaskId(orgId, scheduleId);
const MODELS = JSON.stringify({ instanceId: "claude", model: "invented-model" });
const prompt = "Check the open PRs on acme/app and say which are stuck.";

/** The owner's own message in `chatId`, in a turn only the owner read, and a schedule from it. */
const nativeSetup = Effect.fn("test.nativeSetup")(function* (chatId = "chat-a") {
  yield* setup();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
  yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status,
      event_ids, audience) VALUES ('set-wake', ${orgId}, 'lead-a', 'test', 0, 'completed',
      '["set-event"]', 'owner_only')`;
  const asked = {
    _tag: "chat.message",
    orgId,
    agentId: "lead-a",
    eventId: "set-event",
    receivedAt: "2026-11-09T09:00:00.000Z",
    dedupeKey: null,
    provenance: { _tag: "human", personId: "owner-a", memberId: "owner-member-a" },
    chatId,
    messageId: "set-message",
  };
  yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at,
      queued_at, state, wakeup_id)
    VALUES ('set-event', ${orgId}, 'lead-a', 'chat.message', 'P0', ${JSON.stringify(asked)}, 0, 0,
      'done', 'set-wake')`;
  yield* save({ chatId });
});

const save = Effect.fn("test.nativeSave")(function* (
  overrides: {
    readonly chatId?: string;
    readonly prompt?: string;
    readonly existing?: boolean;
    readonly forChat?: boolean;
    readonly days?: ReadonlyArray<number>;
  } = {},
) {
  yield* (yield* KinSchedules.KinSchedules).save({
    orgId,
    agentId: KinAgentId.make("lead-a"),
    scheduleId,
    existing: overrides.existing ?? false,
    chatId: KinChatId.make(overrides.chatId ?? "chat-a"),
    ...(overrides.forChat === true ? { audience: "shared" as const } : {}),
    sourceEvent: "set-event",
    saidBy: "owner-a",
    title: "Stuck PRs",
    prompt: overrides.prompt ?? prompt,
    every: { at: "09:00", days: overrides.days ?? [1, 2, 3, 4, 5] },
    now: yield* Clock.currentTimeMillis,
  });
});

const nativeRuns = Effect.fn("test.nativeRuns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ eventId: string; agentId: string; origin: string | null }>`SELECT
      event_id AS "eventId", agent_id AS "agentId", json_extract(json, '$.origin') AS origin
    FROM kin_events WHERE org_id = ${orgId} AND tag = 'deferral.due'
      AND json_extract(json, '$.subject.itemId') = ${scheduleId} ORDER BY received_at, event_id`;
});

const nativeCard = Effect.fn("test.nativeCard")(function* () {
  const repo = yield* Repository.KinChatRepository;
  const widget = Option.getOrThrow(
    yield* repo.getWidget({
      orgId,
      widgetId: ScheduledTasks.scheduledTaskWidgetId(orgId, scheduleId),
    }),
  );
  return { widget, state: decodeCard(widget.state) };
});

/**
 * Run now from T3's Scheduled tasks screen, then Kin's next tick. The run before has ended,
 * unless `overlapping`.
 */
const runNow = Effect.fn("test.nativeRunNow")(function* (overlapping = false) {
  if (!overlapping)
    yield* (yield* SqlClient.SqlClient)`UPDATE kin_lead_deliveries SET status = 'delivered'
      WHERE status = 'pending'`;
  yield* TestClock.adjust("1 second");
  yield* (yield* ScheduledTaskService.ScheduledTaskService).runNow({ id: taskId });
  yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
});

const bareThreads = (recorded: ReturnType<typeof harness>["recorded"]) =>
  recorded.launches.filter((launch) => launch.initialMessage !== undefined).length +
  recorded.sends.length;

it.effect(
  "a native schedule is one task and one row, wakes its lead once, and cancels cleanly",
  () => {
    const { recorded, workers, layer } = harness();
    return Effect.gen(function* () {
      yield* nativeSetup();
      const sql = yield* SqlClient.SqlClient;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const [native] = (yield* tasks.list()).tasks;
      assert.include(native, {
        id: taskId,
        prompt,
        projectId: ProjectId.make("kin:a:lead-a"),
        threadId: null,
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      assert.deepEqual(native?.schedule, {
        type: "fixed_time",
        timeOfDay: "09:00",
        weekdays: [1, 2, 3, 4, 5],
      });
      assert.lengthOf((yield* tasks.list()).tasks, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_schedules`, 1);
      yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      assert.equal((yield* nativeCard()).widget.chatId, "chat-a");

      // Its time comes on T3's clock: Kin's lead wakes, owner-only in the owner's chat, no thread.
      yield* TestClock.setTime(Date.parse(native!.nextRunAt!));
      yield* workers.get("scheduled-tasks")!;
      yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      const [run] = yield* nativeRuns();
      assert.lengthOf(yield* nativeRuns(), 1);
      assert.deepInclude(run, { agentId: "lead-a", origin: null });
      assert.equal(bareThreads(recorded), 0);
      assert.equal((yield* nativeCard()).state.lastRun?.status, "running");

      // Nothing worth saying: the lead ends silently and the card says so.
      yield* leadWakeup({ orgId, eventId: run!.eventId, chatId: "chat-a" });
      yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
      assert.include((yield* nativeCard()).state.lastRun, { status: "skipped" });

      yield* runNow();
      const [, next] = yield* nativeRuns();
      const body = "Approve the bank-alert tally?";
      const messageId = KinMessageId.make(
        (yield* leadWakeup({ orgId, eventId: next!.eventId, chatId: "chat-a", body }))!,
      );
      yield* (yield* Repository.KinChatRepository).insertWidget({
        audience: "chat",
        orgId,
        chatId: KinChatId.make("chat-a"),
        messageId,
        widgetId: KinWidgetId.make("bank-alert-question"),
        widgetClass: "native",
        type: "choice",
        state: { question: body },
        source: null,
        feed: null,
        awaiting: [],
        pinnedAt: null,
        closedAt: null,
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      });
      yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
      assert.include((yield* nativeCard()).state.lastRun, {
        status: "posted",
        note: body,
        messageId,
      });

      yield* (yield* KinSchedules.KinSchedules).cancel(orgId, scheduleId);
      assert.lengthOf((yield* tasks.list()).tasks, 0);
      yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_schedules`, 0);
      assert.isNotNull((yield* nativeCard()).widget.closedAt);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a failed save leaves no task that can launch, and an orphaned task is refused", () => {
  const { recorded, layer } = harness();
  return Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
    yield* sql`CREATE TRIGGER refuse_row BEFORE INSERT ON kin_schedules
      BEGIN SELECT RAISE(ABORT, 'unavailable'); END`;
    assert.equal((yield* save().pipe(Effect.flip))._tag, "KinChatError");
    assert.lengthOf((yield* tasks.list()).tasks, 0);
    yield* sql`DROP TRIGGER refuse_row`;

    // What a crash between the two writes would leave: the task with no row. It never launches.
    const { task: orphan } = yield* tasks.upsert({
      commandId: CommandId.make(`kin:schedule:${orgId}:sch-orphan`),
      title: "Orphan",
      prompt,
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
      projectId: ProjectId.make("kin:a:lead-a"),
      threadId: null,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "invented" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
      createdBy: "system",
      creationSource: "server",
    });
    yield* tasks.runNow({ id: orphan.id });
    assert.equal(bareThreads(recorded), 0);
    assert.equal((yield* tasks.list()).tasks[0]?.lastRunStatus, "failed");
  }).pipe(Effect.provide(layer));
});

it.effect("an interrupted native settlement rolls back and a fresh consumer runs it once", () => {
  const { layer, workers } = harness();
  const warnings: unknown[] = [];
  const logger = Logger.layer(
    [
      Logger.make(({ message, logLevel }) => {
        if (logLevel === "Warn" && String(message).startsWith("Kin scheduled run failed"))
          warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );
  return Effect.gen(function* () {
    yield* nativeSetup();
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const drain = Effect.flatMap(ScheduledTasks.KinScheduledTasks, (tasks) =>
      tasks.reconcile(orgId),
    );
    yield* drain;
    yield* TestClock.setTime(Date.parse((yield* tasks.list()).tasks[0]!.nextRunAt!));
    yield* workers.get("scheduled-tasks")!;
    const fire = sql`SELECT consumed_at AS "consumedAt", attempts, retry_at AS "retryAt",
      outcome_json AS outcome FROM kin_trigger_inbox WHERE org_id = ${orgId}
      AND fire_id LIKE ${`ns:${taskId}:%`} ORDER BY fire_id`;
    const pending = [{ consumedAt: null, attempts: 0, retryAt: null, outcome: null }];
    yield* sql`CREATE TEMP TRIGGER abort_native_settle BEFORE UPDATE OF consumed_at ON kin_trigger_inbox
      BEGIN SELECT RAISE(ABORT, 'cut between dispatch and settlement'); END`;
    yield* drain.pipe(Effect.provide(logger));
    assert.lengthOf(warnings, 1);
    assert.include(
      NodeUtil.inspect(warnings[0], { depth: 5 }),
      "cut between dispatch and settlement",
    );
    assert.deepStrictEqual(yield* fire, pending);
    assert.isEmpty(yield* nativeRuns());
    assert.isNull((yield* nativeCard()).state.lastRun);
    yield* sql`DROP TRIGGER abort_native_settle`;
    yield* TestClock.adjust("5 seconds");
    yield* drain.pipe(
      Effect.provide(Layer.fresh(ScheduledTasks.layer.pipe(Layer.provide(Handler.layer)))),
    );
    yield* drain;
    assert.lengthOf(yield* nativeRuns(), 1);
    assert.deepStrictEqual(yield* fire, [
      {
        ...pending[0],
        consumedAt: yield* Clock.currentTimeMillis,
        outcome: '{"outcome":"queued"}',
      },
    ]);
    assert.equal((yield* nativeCard()).state.lastRun?.status, "running");
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { kind: "check-in", recovers: false },
  { kind: "owner task", recovers: false },
  { kind: "check-in", recovers: true },
  { kind: "owner task", recovers: true },
])("native retry: $kind, recovery=$recovers", ({ kind, recovers }) => {
  const { layer, workers } = harness();
  return Effect.gen(function* () {
    yield* nativeSetup();
    const checkIn = kind === "check-in";
    const id = checkIn
      ? KinSchedules.scheduleTaskId(orgId, KinMemoryItemId.make("checkin-weekly"))
      : taskId;
    if (checkIn) yield* legacyCheckIn("weekly");
    else yield* save({ existing: true, days: [2] });
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const scheduled = Effect.map(tasks.list(), ({ tasks }) =>
      tasks.find((task) => task.id === id)!,
    );
    yield* reconcileNative;
    const opens = Date.parse((yield* scheduled).nextRunAt!);
    yield* TestClock.setTime(opens);
    yield* workers.get("scheduled-tasks")!;
    const next = Date.parse((yield* scheduled).nextRunAt!);
    assert.isAbove(next, opens + DAY_MS + 1);
    const sql = yield* SqlClient.SqlClient;
    const oldFire = `ns:${id}:${opens}:scheduled`;
    const fire = sql<{ attempts: number; retryAt: number | null; outcome: string | null }>`
      SELECT attempts, retry_at AS "retryAt", outcome_json AS outcome FROM kin_trigger_inbox
      WHERE org_id = ${orgId} AND fire_id = ${oldFire}`;
    const notices = sql`SELECT chat_id AS chat, body FROM kin_messages WHERE org_id = ${orgId}
      AND message_id LIKE 'kin-run-skipped:%' ORDER BY seq`;
    const runs = sql`SELECT event_id FROM kin_events WHERE org_id = ${orgId}
      AND ${checkIn ? sql`tag = 'pulse'` : sql`tag = 'deferral.due'`} ORDER BY event_id`;
    yield* sql`CREATE TEMP TRIGGER fail_native BEFORE INSERT ON kin_events
      WHEN NEW.tag IN ('pulse', 'deferral.due')
      BEGIN SELECT RAISE(ABORT, 'fixture dispatch failure'); END`;
    let at = opens;
    for (const [index, delay] of (recovers ? [1] : [1, 2, 4, 8, 15, 15]).entries()) {
      yield* TestClock.setTime(at);
      yield* reconcileNative;
      at += delay * MINUTE_MS;
      const retry = [{ attempts: index + 1, retryAt: at, outcome: null }];
      assert.deepStrictEqual(yield* fire, retry);
      yield* TestClock.setTime(at - 1);
      yield* reconcileNative;
      assert.deepStrictEqual(yield* fire, retry);
      assert.isEmpty(yield* runs);
      assert.isEmpty(yield* notices);
    }
    if (recovers) {
      yield* sql`DROP TRIGGER fail_native`;
      yield* TestClock.setTime(at);
      yield* reconcileNative;
      yield* reconcileNative;
      assert.lengthOf(yield* runs, 1);
      assert.isEmpty(yield* notices);
      assert.deepStrictEqual(yield* fire, [
        { attempts: 1, retryAt: null, outcome: '{"outcome":"queued"}' },
      ]);
      return;
    }
    yield* TestClock.setTime(opens + DAY_MS);
    yield* reconcileNative;
    assert.deepStrictEqual(yield* fire, [
      { attempts: 7, retryAt: opens + DAY_MS + 1, outcome: null },
    ]);
    assert.isEmpty(yield* notices);
    yield* TestClock.adjust(1);
    yield* reconcileNative;
    const final = [
      { attempts: 8, retryAt: null, outcome: '{"outcome":"failed","reason":"time passed"}' },
    ];
    assert.deepStrictEqual(yield* fire, final);
    yield* sql`DROP TRIGGER fail_native`;
    yield* reconcileNative;
    assert.isEmpty(yield* runs);
    assert.deepStrictEqual(yield* fire, final);
    const lines = yield* notices;
    assert.lengthOf(lines, 1);
    assert.deepStrictEqual(lines, [
      {
        chat: "chat-a",
        body: `Lead couldn't finish "${checkIn ? "Weekly brief" : "Stuck PRs"}" this time.`,
      },
    ]);
    yield* TestClock.setTime(next);
    yield* workers.get("scheduled-tasks")!;
    yield* reconcileNative;
    assert.lengthOf(yield* runs, 1);
    assert.deepStrictEqual(yield* notices, lines);
  }).pipe(Effect.provide(layer));
});

it.effect("a native run skips while Kin is paused, as Kin's own schedules did", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    yield* nativeSetup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_org_state (org_id, paused, paused_at, paused_by)
      VALUES (${orgId}, 1, 0, 'owner-a')`;
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 0);
    assert.isNull((yield* nativeCard()).state.nextRunAt);
    const notes = yield* sql<{ body: string }>`SELECT body FROM kin_messages
      WHERE org_id = ${orgId} AND kind = 'system' ORDER BY seq`;
    assert.include(
      notes.map((row) => row.body),
      'Skipped "Stuck PRs": Avalon Flow is paused.',
    );
    yield* sql`DELETE FROM kin_org_state`;
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 1);
    assert.isString((yield* nativeCard()).state.nextRunAt);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a schedule set up privately in a group reports to the owner's chat once it is shared",
  () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(start);
      yield* nativeSetupInGroup();
      yield* runNow();
      assert.include((yield* nativeRuns())[0]?.origin ?? "", "group-a");
      assert.equal((yield* nativeCard()).widget.chatId, "group-a");
      // Someone joined since: the private schedule speaks in the owner's chat, owner-only.
      yield* sql`UPDATE kin_chats SET shared_at = 1 WHERE chat_id = 'group-a'`;
      yield* runNow();
      assert.isNull((yield* nativeRuns())[1]?.origin ?? null);
    }).pipe(Effect.provide(layer));
  },
);

const nativeSetupInGroup = Effect.fn("test.nativeSetupInGroup")(function* (
  audience: "owner_only" | "shared" = "owner_only",
  forChat = false,
) {
  yield* seed();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_trigger_settings VALUES (${orgId}, 'Asia/Kolkata', '08:30', '18:30', '03:00', 0, 1, '09:00', '{"from":"21:00","to":"08:00"}')`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
    VALUES ('group-a', ${orgId}, 'team_group', 'Plans', 0, '2026-11-07T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES ('group-owner', ${orgId}, 'group-a', 'person', 'owner-a', 'owner', '2026-11-07T00:00:00.000Z')`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
    VALUES ('group-lead', ${orgId}, 'group-a', 'agent', 'lead-a', 'member', '2026-11-07T00:00:00.000Z')`;
  yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
  yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status,
      event_ids, audience) VALUES ('set-wake', ${orgId}, 'lead-a', 'test', 0, 'completed',
      '["set-event"]', ${audience})`;
  const asked = {
    _tag: "chat.message",
    orgId,
    agentId: "lead-a",
    eventId: "set-event",
    receivedAt: "2026-11-09T09:00:00.000Z",
    dedupeKey: null,
    provenance: { _tag: "human", personId: "owner-a", memberId: "group-owner" },
    chatId: "group-a",
    messageId: "set-message",
  };
  yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at,
      queued_at, state, wakeup_id)
    VALUES ('set-event', ${orgId}, 'lead-a', 'chat.message', 'P0', ${JSON.stringify(asked)}, 0, 0,
      'done', 'set-wake')`;
  yield* save({ chatId: "group-a", forChat });
  yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
});

it.effect("a slot while the routine's last run is still going is skipped and counted", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    yield* nativeSetup();
    yield* (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 1);
    // Its turn hasn't ended: the next two are skipped, one run at a time.
    yield* runNow(true);
    yield* runNow(true);
    assert.lengthOf(yield* nativeRuns(), 1);
    assert.deepInclude((yield* nativeCard()).state, { overlapSkipped: 2 });
    assert.include((yield* nativeCard()).state.lastRun, {
      status: "skipped",
      note: "the last run was still going",
    });
  }).pipe(Effect.provide(layer));
});

it.effect("a routine set for a room of owner-level people runs in that room", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(start);
    yield* nativeSetupInGroup("owner_only", true);
    // A co-owner joined, so the room was shared; the owner and she set it for the room.
    yield* sql`UPDATE kin_chats SET shared_at = 1 WHERE chat_id = 'group-a'`;
    yield* runNow();
    const [run] = yield* sql<{ chatId: string | null; lane: string }>`SELECT
        json_extract(e.json, '$.chatId') AS "chatId", d.chat_id AS lane
      FROM kin_events e JOIN kin_lead_deliveries d ON d.org_id = e.org_id AND d.event_id = e.event_id
      WHERE e.org_id = ${orgId} AND json_extract(e.json, '$.subject.itemId') = ${scheduleId}
      ORDER BY e.received_at`;
    assert.deepStrictEqual(run, { chatId: "group-a", lane: "group-a" });
  }).pipe(Effect.provide(layer));
});

it.effect("a co-owner's routine for them alone runs in their own chat with the agent", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(start);
    yield* nativeSetup("meera-direct");
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('meera', ${orgId}, 'meera', 'Meera Iyer', '2026-11-07T00:00:00.000Z', 'co_owner')`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at, direct_key)
      VALUES ('meera-direct', ${orgId}, 'direct', 0, '2026-11-07T00:00:00.000Z', 'meera:lead-a')`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
        agent_id, role, joined_at)
      VALUES ('meera-in-direct', ${orgId}, 'meera-direct', 'person', 'meera', NULL, 'owner',
          '2026-11-07T00:00:00.000Z'),
        ('lead-in-meera', ${orgId}, 'meera-direct', 'agent', NULL, 'lead-a', 'member',
          '2026-11-07T00:00:00.000Z')`;
    yield* runNow();
    const runIn = yield* sql<{ chatId: string | null; lane: string }>`SELECT
        json_extract(e.json, '$.chatId') AS "chatId", d.chat_id AS lane
      FROM kin_events e JOIN kin_lead_deliveries d ON d.org_id = e.org_id AND d.event_id = e.event_id
      WHERE e.org_id = ${orgId} AND json_extract(e.json, '$.subject.itemId') = ${scheduleId}
      ORDER BY e.received_at`;
    assert.deepStrictEqual(runIn, [{ chatId: "meera-direct", lane: "meera-direct" }]);
  }).pipe(Effect.provide(layer));
});

it.effect("a group's own routine runs in the group, and pauses once its agent left it", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(start);
    // Set in the group by a turn its people read: it is the group's, shown there with who asked.
    yield* nativeSetupInGroup("shared", true);
    yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
        author_person_id, author_member_id, author_role, kind, body, mentions_json, status, created_at)
      VALUES ('set-message', ${orgId}, 'group-a', 50, 'human', 'owner-a', 'group-owner', 'owner',
        'text', 'every morning post the stuck PRs here', '[]', 'posted', '2026-11-09T09:00:00.000Z')`;
    yield* sql`UPDATE kin_chats SET last_seq = 50 WHERE chat_id = 'group-a'`;
    const shown = yield* nativeCard();
    assert.equal(shown.widget.chatId, "group-a");
    assert.equal(shown.state.askedBy?.personId, "owner-a");
    yield* runNow();
    const runIn = yield* sql<{ chatId: string | null; lane: string }>`SELECT
        json_extract(e.json, '$.chatId') AS "chatId", d.chat_id AS lane
      FROM kin_events e JOIN kin_lead_deliveries d ON d.org_id = e.org_id AND d.event_id = e.event_id
      WHERE e.org_id = ${orgId} AND json_extract(e.json, '$.subject.itemId') = ${scheduleId}
      ORDER BY e.received_at`;
    assert.deepStrictEqual(runIn, [{ chatId: "group-a", lane: "group-a" }]);
    const withheld = sql<{ body: string }>`SELECT body FROM kin_messages
      WHERE org_id = ${orgId} AND body LIKE '%without its wording%' ORDER BY seq`;
    assert.lengthOf(yield* withheld, 0);
    // A teammate joined after it was set: the run goes on, its words only to whoever set it.
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
      VALUES ('latecomer', ${orgId}, 'latecomer', 'Latecomer', '2026-11-09T00:00:00.000Z')`;
    yield* sql`UPDATE kin_chats SET shared_at = 1, shared_from_seq = 51 WHERE chat_id = 'group-a'`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
        role, joined_at, joined_seq)
      VALUES ('group-latecomer', ${orgId}, 'group-a', 'person', 'latecomer', 'member',
        '2026-11-10T00:00:00.000Z', 51)`;
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 2);
    const [note] = yield* withheld;
    assert.include(note?.body, `"Stuck PRs" ran in Plans without its wording`);
    assert.include(note?.body, prompt);

    yield* sql`UPDATE kin_chat_members SET left_at = '2026-11-10T00:00:00.000Z'
      WHERE org_id = ${orgId} AND member_id = 'group-lead'`;
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 2);
    const told = yield* sql<{ body: string }>`SELECT body FROM kin_messages
      WHERE org_id = ${orgId} AND kind = 'system' AND body LIKE 'Paused %' ORDER BY seq`;
    assert.lengthOf(told, 1);
    assert.include(told[0]!.body, 'Paused "Stuck PRs": it was for Plans, which');
    const [row] = yield* sql<{ pending: number | null }>`SELECT pending_enabled AS pending
      FROM kin_schedules WHERE org_id = ${orgId}`;
    assert.equal(row?.pending, 0);
    // Paused, a Run now does nothing and tells no one again.
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 2);
    assert.lengthOf(
      yield* sql`SELECT 1 FROM kin_messages WHERE org_id = ${orgId} AND body LIKE 'Paused %'`,
      1,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("an edited prompt is put to the owner once and runs only after he confirms it", () => {
  const { layer } = harness();
  return Effect.gen(function* () {
    yield* nativeSetup();
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const edited = "Merge every open PR on acme/app.";
    const [native] = (yield* tasks.list()).tasks;
    // Reworded in T3's Scheduled tasks screen.
    yield* tasks.upsert({ ...native!, id: taskId, prompt: edited, requireExisting: true });
    yield* runNow();
    const [ask] = yield* nativeRuns();
    // The lead is woken once, in the owner's chat, to ask; nothing else is acted on.
    assert.deepInclude(ask, { agentId: "lead-a", origin: null });
    const [row] = yield* sql<{ asked: string | null; content: string }>`SELECT
        asked_sha256 AS asked, content_sha256 AS content FROM kin_schedules`;
    assert.equal(row?.asked, yield* KinSchedules.promptSha256(edited));
    assert.notEqual(row?.content, row?.asked);
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 1);
    assert.include((yield* nativeCard()).state.lastRun, {
      status: "skipped",
      note: "waiting for you to confirm its new wording.",
    });

    // The owner said yes: kin_schedule with replaces re-binds the hash in place.
    yield* save({ prompt: edited, existing: true });
    assert.lengthOf((yield* tasks.list()).tasks, 1);
    yield* runNow();
    assert.lengthOf(yield* nativeRuns(), 2);
  }).pipe(Effect.provide(layer));
});

it.effect("the card's Pause, Run now and Delete act on the native task", () => {
  const { recorded, workers, layer } = harness();
  return Effect.gen(function* () {
    yield* nativeSetup();
    const chat = yield* Chat.KinChatService;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const drain = (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
    yield* drain;
    const tap = Effect.fn("test.nativeTap")(function* (actionId: string) {
      const { widget } = yield* nativeCard();
      return yield* chat.act(owner, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId,
        value: scheduleId,
        clientActionId: `${actionId}-${widget.revision}`,
      });
    });
    // A run already handed to Kin, then paused before Kin's tick: it doesn't run.
    const due = Effect.fn("test.nativeDue")(function* () {
      yield* TestClock.setTime(Date.parse((yield* tasks.list()).tasks[0]!.nextRunAt!));
      yield* workers.get("scheduled-tasks")!;
    });
    yield* due();
    yield* tap("pause");
    yield* drain;
    assert.isFalse((yield* tasks.list()).tasks[0]!.enabled);
    assert.include((yield* nativeCard()).state, { status: "paused" });
    assert.lengthOf(yield* nativeRuns(), 0);
    // Run now respects the pause even though the press makes it to the handler.
    yield* tap("run_now");
    yield* drain;
    assert.lengthOf(yield* nativeRuns(), 0);
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(
      yield* sql`SELECT 1 FROM kin_trigger_inbox WHERE org_id = ${orgId}
      AND fire_id LIKE ${`ns:${taskId}:tap:%:manual`} AND consumed_at IS NOT NULL
      ORDER BY fire_id`,
      1,
    );
    // The same when the pause comes from T3's Scheduled tasks screen.
    yield* tasks.setEnabled({ id: taskId, enabled: true });
    yield* due();
    yield* tasks.setEnabled({ id: taskId, enabled: false });
    yield* drain;
    assert.lengthOf(yield* nativeRuns(), 0);
    yield* tap("delete");
    yield* drain;
    assert.lengthOf((yield* tasks.list()).tasks, 0);
    assert.isNotNull((yield* nativeCard()).widget.closedAt);
    assert.equal(bareThreads(recorded), 0);
  }).pipe(Effect.provide(layer));
});

const pressNativeCard = Effect.fn("test.pressNativeCard")(function* (clientActionId: string) {
  const { widget } = yield* nativeCard();
  const chat = yield* Chat.KinChatService;
  return yield* chat.act(owner, {
    widgetId: widget.widgetId,
    revision: widget.revision,
    actionId: "run_now",
    value: scheduleId,
    clientActionId,
  });
});

const reconcileNative = Effect.flatMap(ScheduledTasks.KinScheduledTasks, (tasks) =>
  tasks.reconcile(orgId),
);

const nativeFires = Effect.fn("test.nativeFires")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ fireId: string }>`SELECT fire_id AS "fireId" FROM kin_trigger_inbox
    WHERE org_id = ${orgId} AND fire_id LIKE ${`ns:${taskId}:%`} ORDER BY fire_id`;
});

it.effect("Run now probe: a failure writing native run state cannot lose a press", () =>
  Effect.gen(function* () {
    yield* nativeSetup();
    yield* reconcileNative;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TEMP TRIGGER abort_native_start BEFORE UPDATE OF last_run_status ON scheduled_tasks
      WHEN NEW.last_run_status = 'running'
      BEGIN SELECT RAISE(ABORT, 'native scheduler unavailable'); END`;
    yield* pressNativeCard("manual-with-native-unavailable");
    yield* reconcileNative;
    yield* reconcileNative;
    assert.lengthOf(yield* nativeRuns(), 1);
    assert.lengthOf(yield* nativeFires(), 1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["insert", "clear", "persistent insert failure"] as const)(
  "Run now probe: an aborted %s rolls back the receipt and retains the press",
  (cut) =>
    Effect.gen(function* () {
      yield* nativeSetup();
      yield* reconcileNative;
      const sql = yield* SqlClient.SqlClient;
      yield* pressNativeCard("manual-with-aborted-handoff");
      if (cut !== "clear")
        yield* sql`CREATE TEMP TRIGGER abort_native_fire BEFORE INSERT ON kin_trigger_inbox
        BEGIN SELECT RAISE(ABORT, 'inbox write unavailable'); END`;
      else
        yield* sql`CREATE TEMP TRIGGER abort_native_fire BEFORE UPDATE OF run_now_at ON kin_schedules
        WHEN NEW.run_now_at IS NULL AND EXISTS (SELECT 1 FROM kin_trigger_inbox)
        BEGIN SELECT RAISE(ABORT, 'marker clear unavailable'); END`;
      yield* reconcileNative;
      assert.isEmpty(yield* nativeFires());
      assert.isEmpty(yield* nativeRuns());
      assert.equal((yield* KinSchedules.readSchedule(sql, orgId, scheduleId))?.runNowAt, start);
      if (cut === "persistent insert failure") {
        yield* TestClock.adjust(3 * 60_000 - 1);
        yield* reconcileNative;
        assert.equal((yield* KinSchedules.readSchedule(sql, orgId, scheduleId))?.runNowAt, start);
        yield* TestClock.adjust(1);
        yield* reconcileNative;
        yield* reconcileNative;
        assert.isNull((yield* KinSchedules.readSchedule(sql, orgId, scheduleId))?.runNowAt);
        assert.isEmpty(yield* nativeFires());
        const refused = "Avalon Flow couldn't start it now. Ask your agent in the chat.";
        assert.include((yield* nativeCard()).state.lastRun, { status: "skipped", note: refused });
        assert.deepStrictEqual(
          yield* sql`SELECT body FROM kin_messages WHERE org_id = ${orgId}
            AND message_id LIKE 'kin-run-skipped:%' ORDER BY seq`,
          [{ body: refused }],
        );
        yield* pressNativeCard("manual-after-expiry");
      }
      yield* sql`DROP TRIGGER abort_native_fire`;
      yield* reconcileNative.pipe(
        Effect.provide(Layer.fresh(ScheduledTasks.layer.pipe(Layer.provide(Handler.layer)))),
      );
      yield* reconcileNative;
      assert.lengthOf(yield* nativeFires(), 1);
      assert.lengthOf(yield* nativeRuns(), 1);
      assert.isNull((yield* KinSchedules.readSchedule(sql, orgId, scheduleId))?.runNowAt);
    }).pipe(Effect.provide(layer)),
);

const timing = [
  {
    sequence: "before a live slot",
    before: -1,
    native: 0,
    pressFirst: true,
    checkIns: 2,
    ownerRuns: 2,
  },
  {
    sequence: "before an offline slot",
    before: -1,
    native: 12,
    pressFirst: true,
    checkIns: 2,
    ownerRuns: 1,
  },
  {
    sequence: "after an offline slot, before catch-up",
    before: 12,
    native: 12,
    pressFirst: false,
    checkIns: 1,
    ownerRuns: 1,
  },
  {
    sequence: "at the slot, press first",
    before: 0,
    native: 0,
    pressFirst: true,
    checkIns: 1,
    ownerRuns: 1,
  },
  {
    sequence: "at the slot, timer first",
    before: 0,
    native: 0,
    pressFirst: false,
    checkIns: 2,
    ownerRuns: 2,
  },
  {
    sequence: "after a completed slot",
    before: 1,
    native: 0,
    pressFirst: false,
    checkIns: 2,
    ownerRuns: 2,
  },
] as const;

it.effect.each(
  timing.flatMap((row) => (["check-in", "owner task"] as const).map((kind) => ({ ...row, kind }))),
)(
  "Run now timing: $kind $sequence",
  ({ sequence, before, native, pressFirst, checkIns, ownerRuns, kind }) => {
    const { layer, workers, kinTicks } = harness();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const morning = KinMemoryItemId.make("checkin-morning");
      const isCheckIn = kind === "check-in";
      const id = isCheckIn ? KinSchedules.scheduleTaskId(orgId, morning) : taskId;
      yield* nativeSetup();
      if (isCheckIn) yield* legacyCheckIn("morning");
      yield* reconcileNative;
      const original = (yield* tasks.list()).tasks.find((row) => row.id === id)!;
      const opens = Date.parse(original.nextRunAt!);
      const counts = sql<{
        key: string;
      }>`SELECT dedupe_key AS key FROM kin_events WHERE org_id = ${orgId}
        AND tag = 'pulse' AND json_extract(json, '$.checkIn.scheduleId') = ${morning} ORDER BY key`;
      const settle = Effect.fn("test.settleTimingRun")(function* () {
        yield* reconcileNative;
        if (!isCheckIn) {
          const [pending] = yield* sql<{ eventId: string }>`SELECT event_id AS "eventId"
            FROM kin_lead_deliveries WHERE org_id = ${orgId} AND kind = 'scheduled_task'
              AND status = 'pending' ORDER BY event_id`;
          if (pending !== undefined) {
            yield* leadWakeup({ orgId, eventId: pending.eventId, chatId: "chat-a" });
            yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
          }
        }
      });
      const press = Effect.gen(function* () {
        yield* TestClock.setTime(opens + before * 60_000);
        if (isCheckIn)
          yield* CheckIns.act([owner], { orgId, scheduleId: morning, action: "run_now" });
        else yield* pressNativeCard("manual-timing");
        yield* settle();
        const after = (yield* tasks.list()).tasks.find((row) => row.id === id)!;
        assert.equal(
          after.lastRunAt,
          beforeNative?.lastRunAt,
          "press leaves the native watermark alone",
        );
        assert.equal(
          after.nextRunAt,
          beforeNative?.nextRunAt,
          "press leaves the native timer alone",
        );
      });
      const timer = Effect.gen(function* () {
        yield* TestClock.setTime(opens + native * 60_000);
        yield* workers.get("scheduled-tasks")!;
        yield* settle();
      });
      let beforeNative = original;
      if (pressFirst) {
        yield* press;
        yield* timer;
      } else {
        yield* timer;
        beforeNative = (yield* tasks.list()).tasks.find((row) => row.id === id)!;
        yield* press;
      }
      yield* kinTicks.get("kin-scheduled-tasks")!;
      yield* kinTicks.get("kin-scheduled-tasks")!;
      assert.lengthOf(
        isCheckIn ? yield* counts : yield* nativeRuns(),
        isCheckIn ? checkIns : ownerRuns,
      );
      if (sequence === "at the slot, press first" && !isCheckIn) {
        assert.isUndefined((yield* nativeCard()).state.overlapSkipped);
      }
    }).pipe(Effect.provide(Layer.merge(layer, identity)));
  },
);

it.effect("Run now probe: two presses in the same millisecond run once each", () =>
  Effect.gen(function* () {
    yield* nativeSetup();
    yield* reconcileNative;
    const settled = new Set<string>();
    for (const [count, id] of [
      [1, "manual-one"],
      [2, "manual-two"],
    ] as const) {
      yield* pressNativeCard(id);
      yield* reconcileNative;
      yield* reconcileNative;
      const current = yield* nativeRuns();
      assert.lengthOf(current, count);
      assert.lengthOf(yield* nativeFires(), count);
      const next = current.find(({ eventId }) => !settled.has(eventId))!;
      yield* leadWakeup({ orgId, eventId: next.eventId, chatId: "chat-a" });
      yield* (yield* LeadDelivery.KinLeadDelivery).settle(orgId);
      settled.add(next.eventId);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "no task",
  "non-Kin task id",
  "older task id",
  "unarchived inbox",
  "unarchived inbox on the timer",
  "deleted inbox",
  "wrong inbox project",
  "webhook task",
  "bound task",
  "wrong project",
  "missing inbox",
] as const)("native admission: %s", (shape) => {
  const { layer, workers } = harness(
    undefined,
    Layer.empty,
    shape.startsWith("unarchived inbox")
      ? { archivedAt: null }
      : shape === "deleted inbox"
        ? { deletedAt: DateTime.makeUnsafe(start) }
        : shape === "wrong inbox project"
          ? { projectId: ProjectId.make("other-project") }
          : undefined,
  );
  return Effect.gen(function* () {
    yield* nativeSetup();
    yield* reconcileNative;
    if (shape !== "unarchived inbox on the timer")
      yield* pressNativeCard("manual-with-invalid-backing");
    const sql = yield* SqlClient.SqlClient;
    let id: string = taskId;
    switch (shape) {
      case "no task":
        yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${taskId}`;
        break;
      case "older task id":
      case "non-Kin task id": {
        const forgedId =
          shape === "older task id"
            ? "scheduled-task:kin:schedule:earlier-id"
            : "scheduled-task:other";
        id = forgedId;
        yield* sql`UPDATE scheduled_tasks SET task_id = ${forgedId} WHERE task_id = ${taskId}`;
        yield* sql`UPDATE kin_schedules SET task_id = ${forgedId} WHERE org_id = ${orgId}
            AND schedule_id = ${scheduleId}`;
        break;
      }
      case "webhook task":
        yield* sql`UPDATE scheduled_tasks SET schedule_json = '{"type":"webhook"}' WHERE task_id = ${taskId}`;
        break;
      case "bound task":
        yield* sql`UPDATE scheduled_tasks SET thread_id = 'unrelated-thread' WHERE task_id = ${taskId}`;
        break;
      case "wrong project":
        yield* sql`UPDATE scheduled_tasks SET project_id = 'unrelated-project' WHERE task_id = ${taskId}`;
        break;
      case "missing inbox":
        yield* sql`UPDATE kin_schedules SET inbox_thread_id = 'missing-thread'
            WHERE org_id = ${orgId} AND schedule_id = ${scheduleId}`;
        break;
    }
    yield* reconcileNative;
    yield* reconcileNative;
    if (shape.startsWith("unarchived inbox") || shape === "older task id") {
      const pressed = shape === "unarchived inbox on the timer" ? 0 : 1;
      assert.lengthOf(yield* nativeRuns(), pressed, "Avalon Flow press");
      yield* sql`UPDATE kin_lead_deliveries SET status = 'delivered' WHERE org_id = ${orgId}`;
      const native = yield* KinSchedules.readNativeTask(sql, id);
      yield* TestClock.setTime(Date.parse(native!.nextRunAt!));
      yield* workers.get("scheduled-tasks")!;
      yield* reconcileNative;
      assert.lengthOf(yield* nativeRuns(), pressed + 1, "native timer");
      return;
    }
    const refused = "Avalon Flow couldn't start it now. Ask your agent in the chat.";
    assert.isEmpty(
      yield* sql`SELECT fire_id FROM kin_trigger_inbox WHERE org_id = ${orgId}
        ORDER BY fire_id`,
    );
    assert.isEmpty(yield* nativeRuns());
    assert.include((yield* nativeCard()).state.lastRun, { status: "skipped", note: refused });
    assert.isNull((yield* KinSchedules.readSchedule(sql, orgId, scheduleId))?.runNowAt ?? null);
    assert.deepStrictEqual(
      yield* sql`SELECT chat_id AS "chatId", body FROM kin_messages WHERE org_id = ${orgId}
          AND message_id LIKE 'kin-run-skipped:%' ORDER BY seq`,
      [{ chatId: "chat-a", body: refused }],
    );
  }).pipe(Effect.provide(layer));
});

const legacyCheckIn = Effect.fn("test.legacyCheckIn")(function* (
  kind: "morning" | "afternoon" | "weekly" | "evening",
) {
  const [title, at, days] = (
    {
      morning: ["Morning check-in", "09:30", [0, 1, 2, 3, 4, 5, 6]],
      afternoon: ["Afternoon check-in", "15:30", [1, 2, 3, 4, 5]],
      weekly: ["Weekly brief", "09:00", [1]],
      evening: ["Evening summary", "18:30", [1, 2, 3, 4, 5]],
    } as const
  )[kind];
  const now = yield* Clock.currentTimeMillis;
  const schedules = yield* KinSchedules.KinSchedules;
  yield* schedules.save({
    orgId,
    agentId: KinAgentId.make("lead-a"),
    scheduleId: KinMemoryItemId.make(`checkin-${kind}`),
    existing: false,
    chatId: KinChatId.make("chat-a"),
    sourceEvent: `kin-seed:check-ins:${orgId}`,
    saidBy: owner.personId,
    title,
    prompt: title,
    every: onHostClock(at, days, "Asia/Kolkata", KinSchedules.hostTimeZone(), now),
    around: true,
    checkIn: true,
    now,
  });
});

it.effect(
  "Settings' check-ins show in the owner's time, and a new time, off and remove reach the task",
  () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      yield* nativeSetup();
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const drain = (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      const people = [owner];
      const added = yield* CheckIns.save(people, {
        orgId,
        agentId: KinAgentId.make("lead-a"),
        title: "Morning check-in",
        what: "Look over what needs attention.",
        at: "09:30",
        days: [1, 2, 3, 4, 5],
      });
      // The chat-made schedule is not a check-in, so only the new one is listed.
      assert.lengthOf(added.checkIns, 1);
      const [made] = added.checkIns;
      // J12: it fires somewhere around 09:30, so Settings says "around", never 09:25.
      assert.include(made, {
        at: "09:30",
        around: true,
        agentName: "Lead",
        on: true,
        runNowPending: false,
      });
      assert.deepStrictEqual(made!.days, [1, 2, 3, 4, 5]);
      assert.equal(added.zone, "Asia/Kolkata");
      const moved = yield* CheckIns.save(people, {
        orgId,
        scheduleId: made!.scheduleId,
        agentId: made!.agentId,
        title: made!.title,
        what: made!.what,
        at: "11:00",
        days: [1, 3],
      });
      assert.include(moved.checkIns[0], { at: "11:00" });
      assert.lengthOf((yield* tasks.list()).tasks, 2);
      const act = (action: "run_now" | "turn_off" | "remove") =>
        CheckIns.act(people, { orgId, scheduleId: made!.scheduleId, action });
      assert.include((yield* act("turn_off")).checkIns[0], { on: false });
      assert.include((yield* act("run_now")).checkIns[0], { runNowPending: true });
      yield* drain;
      const native = (yield* tasks.list()).tasks.find((row) => row.title === "Morning check-in");
      assert.include(native, { enabled: false, lastRunAt: null, runCount: 0 });
      assert.include((yield* CheckIns.list(people, orgId)).checkIns[0], { runNowPending: false });
      assert.lengthOf((yield* act("remove")).checkIns, 0);
      yield* drain;
      assert.lengthOf((yield* tasks.list()).tasks, 1);
      // A default check-in moved here stays put when the owner's zone is followed again.
      const schedules = yield* KinSchedules.KinSchedules;
      yield* seedCheckIns(orgId, schedules);
      const morning = KinMemoryItemId.make("checkin-morning");
      const seeded = (yield* CheckIns.list(people, orgId)).checkIns.find(
        (row) => row.scheduleId === morning,
      )!;
      yield* CheckIns.save(people, { orgId, ...seeded, at: "08:15" });
      yield* followOwnerZone(orgId, schedules);
      const kept = (yield* CheckIns.list(people, orgId)).checkIns.find(
        (row) => row.scheduleId === morning,
      );
      assert.include(kept, { at: "08:15" });
      assert.notProperty(kept, "numbers");
      // Only the weekly brief has the pipeline switch: off until turned on, and off again.
      const weekly = KinMemoryItemId.make("checkin-weekly");
      const weeklyRow = (read: { readonly checkIns: ReadonlyArray<KinCheckIn> }) =>
        read.checkIns.find((row) => row.scheduleId === weekly);
      assert.deepStrictEqual(weeklyRow(yield* CheckIns.list(people, orgId))?.numbers, []);
      const numbers = (scheduleId: KinMemoryItemId, action: "numbers_on" | "numbers_off") =>
        CheckIns.act(people, { orgId, scheduleId, action });
      assert.deepInclude(weeklyRow(yield* numbers(weekly, "numbers_on")), {
        numbers: ["pipeline"],
      });
      assert.isTrue(yield* weeklyPipelineOf(orgId));
      assert.equal((yield* numbers(morning, "numbers_on").pipe(Effect.flip))._tag, "KinChatError");
      assert.deepInclude(weeklyRow(yield* numbers(weekly, "numbers_off")), { numbers: [] });
      assert.isFalse(yield* weeklyPipelineOf(orgId));
      // Someone who isn't owner-level is refused, the switch included.
      const teammate = { ...owner, personId: KinPersonId.make("teammate-a") };
      const refused = yield* CheckIns.list([teammate], orgId).pipe(Effect.flip);
      assert.equal(refused._tag, "KinChatError");
      const notTheirs = yield* CheckIns.act([teammate], {
        orgId,
        scheduleId: weekly,
        action: "numbers_on",
      }).pipe(Effect.flip);
      assert.equal(notTheirs._tag, "KinChatError");
      assert.isFalse(yield* weeklyPipelineOf(orgId));
    }).pipe(Effect.provide(Layer.merge(layer, identity)));
  },
);

it.effect("a check-in the host slept through fires once when Kin is back that day", () => {
  const { layer, kinTicks, workers } = harness(new Set<string>());
  return Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
    const tick = kinTicks.get("kin-scheduled-tasks")!;
    yield* tick;
    // Keep the three-hour boundary on the same host day, including in Brisbane.
    const added = yield* CheckIns.save([owner], {
      orgId,
      agentId: KinAgentId.make("lead-a"),
      title: "Catch-up check-in",
      what: "Look over the day.",
      at: "16:00",
      days: [0, 1, 2, 3, 4, 5, 6],
    });
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    const checkIn = (yield* tasks.list()).tasks.find((row) => row.title === "Catch-up check-in")!;
    assert.isNotNull(checkIn.nextRunAt);
    const opens = Date.parse(checkIn.nextRunAt!);
    // Kin's pass runs just before T3's scheduler sees the slot, so its minutely work is done.
    yield* TestClock.setTime(opens + 12 * 60_000 - 5_000);
    yield* tick;
    // The host sleeps through the slot and wakes twelve minutes in: T3 skips the run as missed.
    yield* TestClock.setTime(opens + 12 * 60_000);
    yield* workers.get("scheduled-tasks")!;
    const skipped = (yield* tasks.list()).tasks.find((row) => row.id === checkIn.id)!;
    assert.isAbove(Date.parse(skipped.nextRunAt!), opens + 12 * 60_000);
    // An owner press before catch-up covers the slot T3 just passed over.
    const press = CheckIns.act([owner], {
      orgId,
      scheduleId: added.checkIns.find((row) => row.title === checkIn.title)!.scheduleId,
      action: "run_now",
    });
    yield* press;
    yield* sql`CREATE TEMP TRIGGER hold_manual_receipt BEFORE UPDATE OF consumed_at ON kin_trigger_inbox
      WHEN OLD.fire_id LIKE '%:manual' BEGIN SELECT RAISE(ABORT, 'check-in settlement unavailable'); END`;
    yield* reconcileNative;
    assert.isNull((yield* tasks.list()).tasks.find((row) => row.id === checkIn.id)?.lastRunAt);
    yield* tick;
    const recovered = yield* sql<{ fireId: string; done: number }>`SELECT
      fire_id AS "fireId", consumed_at IS NOT NULL AS done
      FROM kin_trigger_inbox WHERE org_id = ${orgId} AND fire_id LIKE ${`ns:${checkIn.id}:%`}
      ORDER BY fire_id`;
    assert.lengthOf(recovered, 1);
    assert.match(recovered[0]!.fireId, /:tap:[^:]+:manual$/);
    assert.equal(recovered[0]!.done, 0);
    yield* sql`DROP TRIGGER hold_manual_receipt`;
    yield* reconcileNative;
    // A press at three hours also covers the slot for offline-skip reporting.
    const next = opens + 24 * 60 * 60_000;
    yield* TestClock.setTime(next + 3 * 60 * 60_000);
    yield* workers.get("scheduled-tasks")!;
    yield* press;
    yield* reconcileNative;
    yield* tick;
    yield* tick;
    assert.deepStrictEqual(
      yield* sql`SELECT kind, ref, reason, at FROM kin_offline_skips
        WHERE ref LIKE ${`ns:${checkIn.id}:%`} ORDER BY at`,
      [],
    );
    assert.isEmpty(
      yield* sql`SELECT fire_id FROM kin_trigger_inbox WHERE org_id = ${orgId}
      AND fire_id = ${`ns:${checkIn.id}:${next}:scheduled`}`,
    );
    const third = next + 24 * 60 * 60_000;
    yield* TestClock.setTime(third + 3 * 60 * 60_000 - 60_000);
    yield* workers.get("scheduled-tasks")!;
    yield* tick;
    yield* tick;
    const thirdFire = `ns:${checkIn.id}:${third}:scheduled`;
    assert.deepStrictEqual(
      yield* sql`SELECT fire_id AS "fireId", consumed_at IS NOT NULL AS done
        FROM kin_trigger_inbox WHERE org_id = ${orgId} AND fire_id = ${thirdFire}`,
      [{ fireId: thirdFire, done: 1 }],
    );
  }).pipe(Effect.provide(Layer.merge(layer, identity)));
});

it.effect("the weekly check-in follows the owner's clock across daylight saving", () => {
  const { layer, kinTicks, workers } = harness();
  return Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
    yield* sql`UPDATE kin_trigger_settings SET time_zone = 'America/New_York' WHERE org_id = ${orgId}`;
    const tick = kinTicks.get("kin-scheduled-tasks")!;
    yield* TestClock.setTime(Date.parse("2026-10-26T11:00:00Z"));
    yield* tick;
    const weekly = KinMemoryItemId.make("checkin-weekly");
    const id = KinSchedules.scheduleTaskId(orgId, weekly);
    yield* CheckIns.act([owner], { orgId, scheduleId: weekly, action: "turn_on" });
    yield* tick;
    const fires = sql`SELECT fire_id AS id FROM kin_trigger_inbox WHERE org_id = ${orgId}
      AND fire_id LIKE ${`ns:${id}:%`} ORDER BY received_at, fire_id`;
    const pulses = sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId} AND tag = 'pulse'
      AND json_extract(json, '$.checkIn.scheduleId') = ${weekly} ORDER BY received_at, event_id`;
    const expected = [];
    for (const nine of ["2026-10-26T13:00:00.000Z", "2026-11-02T14:00:00.000Z"]) {
      const nominal = Date.parse(nine);
      const host = DateTime.toParts(
        DateTime.makeZonedUnsafe(nominal, { timeZone: KinSchedules.hostTimeZone() }),
      );
      // The five-minute lead-in cannot extend into the previous host day.
      const at = nominal - Math.min(5, host.hour * 60 + host.minute) * 60_000;
      const opens = DateTime.formatIso(DateTime.makeUnsafe(at));
      yield* TestClock.setTime(at - 60_000);
      yield* tick;
      assert.equal((yield* KinSchedules.readNativeTask(sql, id))?.nextRunAt, opens);
      yield* workers.get("scheduled-tasks")!;
      yield* tick;
      assert.deepStrictEqual(yield* fires, expected);
      yield* TestClock.setTime(at);
      yield* workers.get("scheduled-tasks")!;
      yield* tick;
      expected.push({ id: `ns:${id}:${at}:scheduled` });
      assert.deepStrictEqual(yield* fires, expected);
      assert.lengthOf(yield* pulses, expected.length);
    }
  }).pipe(Effect.provide(Layer.merge(layer, identity)));
});

it.effect(
  "startup seeds four default check-ins, follows the owner's time zone, and applies all Settings actions",
  () => {
    const projects = new Set<string>();
    const { layer, kinTicks, workers } = harness(projects);
    return Effect.gen(function* () {
      yield* setup();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
      const host = KinSchedules.hostTimeZone();
      const weeklyTime = Date.parse("2026-11-16T03:30:00Z");
      const weeklyAt = onHostClock("09:00", [1], "Asia/Kolkata", host, weeklyTime).at;
      const opens = KinSchedules.looseWindowStartAt(weeklyTime, host, weeklyAt);
      yield* TestClock.setTime(opens - 60_000);
      const tick = kinTicks.get("kin-scheduled-tasks")!;
      yield* tick;
      assert.isTrue(projects.has(`kin:${orgId}:lead-a`));
      const people = [owner];
      const listed = (yield* CheckIns.list(people, orgId)).checkIns;
      assert.deepStrictEqual(Object.fromEntries(listed.map((row) => [row.scheduleId, row.on])), {
        "checkin-weekly": false,
        "checkin-morning": true,
        "checkin-afternoon": false,
        "checkin-evening": false,
      });

      const weekly = KinMemoryItemId.make("checkin-weekly");
      const taskId = KinSchedules.scheduleTaskId(orgId, weekly);
      const drain = (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      const runNative = workers.get("scheduled-tasks")!;
      const fires = sql<{ id: string }>`SELECT fire_id AS id FROM kin_trigger_inbox
        WHERE org_id = ${orgId} AND fire_id LIKE ${`ns:${taskId}:%`} ORDER BY fire_id`;
      const weeklyPulse = sql`SELECT dedupe_key AS key FROM kin_events WHERE org_id = ${orgId}
        AND tag = 'pulse' AND json_extract(json, '$.checkIn.scheduleId') = ${weekly}`;
      yield* TestClock.setTime(opens);
      yield* runNative;
      yield* tick;
      assert.isEmpty(yield* fires);
      assert.isEmpty(yield* weeklyPulse);

      const zone = "Asia/Dubai";
      yield* sql`UPDATE kin_trigger_settings SET time_zone = ${zone} WHERE org_id = ${orgId}`;
      yield* followOwnerZone(orgId, yield* KinSchedules.KinSchedules);
      assert.deepStrictEqual(
        (yield* CheckIns.list(people, orgId)).checkIns.map(({ scheduleId, at, on }) => ({
          scheduleId,
          at,
          on,
        })),
        listed.map(({ scheduleId, at, on }) => ({ scheduleId, at, on })),
      );
      for (const row of listed) {
        const stored = (yield* KinSchedules.readSchedule(sql, orgId, row.scheduleId))!;
        const native = (yield* KinSchedules.readNativeTask(sql, stored.taskId))!;
        assert.deepStrictEqual(
          KinSchedules.everyOf(native, stored.looseAt),
          onHostClock(row.at, row.days, zone, host, opens),
        );
        assert.equal(native.enabled, row.on ? 1 : 0);
      }

      const enabled = yield* CheckIns.act(people, { orgId, scheduleId: weekly, action: "turn_on" });
      assert.isTrue(enabled.checkIns.find((row) => row.scheduleId === weekly)!.on);
      yield* drain;
      const native = (yield* KinSchedules.readNativeTask(sql, taskId))!;
      assert.equal(native.enabled, 1);
      const due = Date.parse(native.nextRunAt!);
      assert.equal(
        due,
        KinSchedules.looseWindowStartAt(
          Date.parse("2026-11-16T05:00:00Z"),
          host,
          onHostClock("09:00", [1], zone, host, opens).at,
        ),
      );
      yield* TestClock.setTime(due);
      yield* runNative;
      yield* drain;
      assert.deepStrictEqual(yield* fires, [{ id: `ns:${taskId}:${due}:scheduled` }]);
      assert.deepStrictEqual(yield* weeklyPulse, [{ key: "checkin:checkin-weekly:2026-11-16" }]);

      yield* TestClock.adjust(1);
      const requested = yield* CheckIns.act(people, {
        orgId,
        scheduleId: weekly,
        action: "run_now",
      });
      assert.isTrue(requested.checkIns.find((row) => row.scheduleId === weekly)?.runNowPending);
      yield* sql`CREATE TEMP TRIGGER abort_checkin_settlement BEFORE UPDATE OF consumed_at ON kin_trigger_inbox
        BEGIN SELECT RAISE(ABORT, 'check-in settlement unavailable'); END`;
      yield* drain;
      assert.isNull((yield* KinSchedules.readSchedule(sql, orgId, weekly))?.runNowAt);
      assert.isTrue(
        (yield* CheckIns.list(people, orgId)).checkIns.find((row) => row.scheduleId === weekly)
          ?.runNowPending,
      );
      yield* sql`DROP TRIGGER abort_checkin_settlement`;
      yield* drain;
      yield* drain;
      const [scheduled, manual, ...other] = yield* fires;
      assert.equal(scheduled?.id, `ns:${taskId}:${due}:scheduled`);
      assert.match(manual!.id, /^ns:.*:tap:[^:]+:manual$/);
      assert.isEmpty(other);
      assert.isFalse(
        (yield* CheckIns.list(people, orgId)).checkIns.find((row) => row.scheduleId === weekly)
          ?.runNowPending,
      );
      yield* CheckIns.act(people, { orgId, scheduleId: weekly, action: "turn_off" });
      yield* drain;
      assert.equal((yield* KinSchedules.readNativeTask(sql, taskId))?.enabled, 0);
      yield* CheckIns.act(people, { orgId, scheduleId: weekly, action: "remove" });
      yield* drain;
      assert.isUndefined(yield* KinSchedules.readNativeTask(sql, taskId));
    }).pipe(Effect.provide(Layer.merge(layer, identity)));
  },
);

it.effect("startup and reseeding leave an existing company's enabled check-ins unchanged", () => {
  const { layer, kinTicks } = harness();
  return Effect.gen(function* () {
    yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
    for (const kind of ["morning", "afternoon", "weekly", "evening"] as const)
      yield* legacyCheckIn(kind);
    yield* sql`INSERT INTO kin_pulse_seeds (org_id, seed, seeded_at)
      VALUES (${orgId}, 'check-ins', 0)`;
    const schedules = sql`SELECT * FROM kin_schedules WHERE org_id = ${orgId} ORDER BY schedule_id`;
    const native = sql`SELECT task.* FROM scheduled_tasks task
      JOIN kin_schedules row ON row.task_id = task.task_id WHERE row.org_id = ${orgId}
      ORDER BY task.task_id`;
    const ledger = sql`SELECT * FROM kin_pulse_seeds WHERE org_id = ${orgId} ORDER BY seed`;
    const before = { schedules: yield* schedules, native: yield* native, ledger: yield* ledger };
    const listed = (yield* CheckIns.list([owner], orgId)).checkIns;
    assert.lengthOf(
      listed.filter((row) => row.on),
      4,
    );
    yield* kinTicks.get("kin-scheduled-tasks")!;
    yield* seedCheckIns(orgId, yield* KinSchedules.KinSchedules);
    assert.deepStrictEqual(
      { schedules: yield* schedules, native: yield* native, ledger: yield* ledger },
      before,
    );
  }).pipe(Effect.provide(Layer.merge(layer, identity)));
});

it.effect(
  "briefs are their receiver's own: Settings and the chat move one schedule, and days and off reach it",
  () => {
    let evening: string | null = null;
    const connectionId = KinConnectionId.make("brief-calendar");
    const eventId = "outside-appointment";
    let updatedAt = 0;
    let seenThrough = 0;
    const { layer, kinTicks, workers } = harness(
      undefined,
      Layer.merge(
        Layer.mock(RoutineContent.KinRoutineContent)({
          eveningFacts: () => Effect.sync(() => evening),
        }),
        Layer.mock(KinConnections)({
          activity: () =>
            Clock.currentTimeMillis.pipe(
              Effect.map((until) => ({
                _tag: "mail" as const,
                connectionId,
                since: seenThrough,
                until,
                account: null,
                cursor: null,
                mail: [],
                calendar:
                  updatedAt > seenThrough
                    ? [
                        {
                          eventId,
                          summary: "Outside appointment",
                          start: null,
                          status: null,
                          updated: iso(updatedAt),
                        },
                      ]
                    : [],
              })),
            ),
          activitySeen: (_orgId, _connectionId, until) =>
            Effect.sync(() => {
              seenThrough = until;
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      yield* setup();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_leads SET models_json = ${MODELS} WHERE org_id = ${orgId}`;
      yield* kinTicks.get("kin-scheduled-tasks")!;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const drain = (yield* ScheduledTasks.KinScheduledTasks).reconcile(orgId);
      const host = KinSchedules.hostTimeZone();
      const zone = "Asia/Kolkata";
      const weekdays = [1, 2, 3, 4, 5];
      const people = [owner];
      const native = (title: string) =>
        tasks.list().pipe(Effect.map(({ tasks }) => tasks.find((row) => row.title === title)!));
      for (const kind of ["afternoon", "evening"] as const) {
        yield* CheckIns.act(people, {
          orgId,
          scheduleId: KinMemoryItemId.make(`checkin-${kind}`),
          action: "turn_on",
        });
      }
      yield* drain;
      assert.deepStrictEqual((yield* CheckIns.briefs(people, orgId)).briefs, [
        { kind: "morning", at: "09:30", days: [0, 1, 2, 3, 4, 5, 6], around: true, on: true },
        { kind: "afternoon", at: "15:30", days: weekdays, around: true, on: true },
        { kind: "evening", at: "18:30", days: weekdays, around: true, on: true },
      ]);

      const summaries = sql<{ outsideId: string | null }>`
        SELECT json_extract(json, '$.outside[0].id') AS "outsideId" FROM kin_events
        WHERE org_id = ${orgId} AND tag = 'pulse' AND dedupe_key LIKE 'checkin:checkin-evening:%'
        ORDER BY queued_at`;
      yield* sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind,
          url_host, auth, reach, state, created_at, updated_at)
        VALUES (${orgId}, ${connectionId}, 'google', 'Company calendar', 'builtin',
          'google.example', 'oauth', 'closed', 'active', 1, 1)`;
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in, created_at)
        VALUES (${orgId}, 'work', 'Work', 'W', 1, 0) ON CONFLICT DO NOTHING`;
      const hour = 60 * 60_000;
      for (const { activity, task, queued } of [
        { activity: null, task: null, queued: 0 },
        { activity: '{"routine":"evening_summary"}', task: null, queued: 1 },
        { activity: null, task: "due today", queued: 1 },
        { activity: null, task: "untold late task", queued: 1 },
      ] as const) {
        const before = (yield* summaries).length;
        const at = Date.parse((yield* native("Evening summary")).nextRunAt!);
        evening = activity;
        if (activity !== null) updatedAt = at;
        if (task !== null) {
          const dueAt = task === "due today" ? at + hour : at - 48 * hour;
          yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
              owner_kind, owner_id, due_at, created_by_kind, created_by_id, origin_key, created_at, updated_at)
            VALUES (${orgId}, 'invented-task', 'work', 'W-91', 'Invented handoff', 'doing', 'person',
              ${owner.personId}, ${dueAt}, 'person', ${owner.personId}, 'invented-task', ${at}, ${at})`;
        }
        yield* TestClock.setTime(at);
        yield* workers.get("scheduled-tasks")!;
        yield* drain;
        assert.lengthOf(
          yield* summaries,
          before + queued,
          task ?? (activity === null ? "quiet" : "activity only"),
        );
        if (task !== null)
          yield* sql`DELETE FROM kin_records WHERE org_id = ${orgId} AND record_id = 'invented-task'`;
      }

      const [first, second] = yield* summaries;
      assert.equal(first?.outsideId, `${eventId}:${iso(updatedAt)}`);
      assert.isNull(second?.outsideId, "the next check-in must not repeat a seen outside item");

      // Off: the task stops, so its next slot brings nothing; on again, it comes back.
      const save = (input: Omit<Parameters<typeof CheckIns.saveBrief>[1], "orgId">) =>
        CheckIns.saveBrief(people, { orgId, ...input });
      assert.include(
        (yield* save({ kind: "evening", at: "18:30", days: weekdays, on: false })).briefs[2],
        { on: false },
      );
      yield* drain;
      assert.isFalse((yield* native("Evening summary")).enabled);
      yield* TestClock.adjust("1 day");
      yield* workers.get("scheduled-tasks")!;
      yield* drain;
      assert.lengthOf(yield* summaries, 3);
      yield* save({ kind: "evening", at: "18:30", days: weekdays, on: true });
      yield* drain;
      assert.isTrue((yield* native("Evening summary")).enabled);

      // A day switched off is off the task; the agent's list of check-ins says the same.
      const noSaturday = [0, 1, 2, 3, 4, 5];
      yield* save({ kind: "morning", at: "08:00", days: noSaturday, on: true });
      const morning = onHostClock("08:00", noSaturday, zone, host, yield* Clock.currentTimeMillis);
      assert.deepStrictEqual(
        KinSchedules.everyOf(
          (yield* KinSchedules.readNativeTask(
            sql,
            KinSchedules.scheduleTaskId(orgId, "checkin-morning"),
          ))!,
          morning.at,
        ),
        morning,
      );
      // In the owner's own time, whatever the host's clock says.
      const index = () =>
        checkInIndex(orgId, KinAgentId.make("lead-a")).pipe(
          Effect.map((lines) => lines.join("\n")),
        );
      assert.include(
        yield* index(),
        "checkin-morning Morning check-in: around 08:00 Sun, Mon, Tue, Wed, Thu, Fri",
      );

      // A form opened before its days changed elsewhere saves its new time onto those days.
      const schedules = yield* KinSchedules.KinSchedules;
      const opened = (yield* CheckIns.briefs(people, orgId)).briefs[0]!;
      const chief = (yield* KinSchedules.readSchedule(sql, orgId, "checkin-morning"))!;
      yield* schedules.save({
        orgId,
        agentId: chief.agentId,
        scheduleId: chief.scheduleId,
        existing: true,
        chatId: chief.chatId,
        sourceEvent: "chat-event",
        saidBy: owner.personId,
        title: "Morning check-in",
        prompt: (yield* native("Morning check-in")).prompt,
        every: onHostClock("08:00", [1, 2, 3], zone, host, yield* Clock.currentTimeMillis),
        around: true,
        checkIn: true,
        now: yield* Clock.currentTimeMillis,
      });
      // A row with no owner's time of its own is listed from its host time, turned back.
      assert.include(
        yield* index(),
        "checkin-morning Morning check-in: around 08:00 Mon, Tue, Wed",
      );
      assert.include((yield* save({ ...opened, at: "08:15", changed: ["at"] })).briefs[0], {
        at: "08:15",
      });
      assert.deepStrictEqual((yield* CheckIns.briefs(people, orgId)).briefs[0]!.days, [1, 2, 3]);

      // The chat moves the same row (kin_schedule with replaces), and Settings shows it.
      const row = (yield* KinSchedules.readSchedule(sql, orgId, "checkin-afternoon"))!;
      yield* schedules.save({
        orgId,
        agentId: row.agentId,
        scheduleId: row.scheduleId,
        existing: true,
        chatId: row.chatId,
        sourceEvent: "chat-event",
        saidBy: owner.personId,
        title: "Afternoon check-in",
        prompt: "Afternoon check-in.",
        every: onHostClock("16:45", weekdays, zone, host, yield* Clock.currentTimeMillis),
        around: true,
        checkIn: true,
        now: yield* Clock.currentTimeMillis,
      });
      assert.include((yield* CheckIns.briefs(people, orgId)).briefs[1], {
        kind: "afternoon",
        at: "16:45",
      });
      assert.lengthOf(
        (yield* tasks.list()).tasks.filter((one) => one.title.startsWith("After")),
        1,
      );

      // Made exact on T3's screen, with new wording not yet confirmed: a new time keeps it
      // exact, and approves no wording.
      const afternoon = KinSchedules.scheduleTaskId(orgId, "checkin-afternoon");
      const before = (yield* CheckIns.briefs(people, orgId)).briefs[1]!;
      yield* sql`UPDATE scheduled_tasks SET prompt = 'Afternoon check-in, and chase every invoice.',
        schedule_json = json_set(schedule_json, '$.timeOfDay', '17:00') WHERE task_id = ${afternoon}`;
      yield* sql`UPDATE kin_schedules SET asked_sha256 = 'asked' WHERE task_id = ${afternoon}`;
      const approved = (yield* KinSchedules.readSchedule(sql, orgId, "checkin-afternoon"))!;
      const exact = (yield* CheckIns.briefs(people, orgId)).briefs[1]!;
      assert.include(exact, { around: false });
      // Its switch, as the list showed it before that, turns it off and puts no time back.
      assert.include((yield* save({ ...before, on: false, changed: ["on"] })).briefs[1], {
        at: exact.at,
        around: false,
        on: false,
      });
      assert.include(
        (yield* save({ kind: "afternoon", at: "18:00", days: weekdays, on: true })).briefs[1],
        { at: "18:00", around: false },
      );
      const moved = (yield* KinSchedules.readSchedule(sql, orgId, "checkin-afternoon"))!;
      assert.include(moved, {
        contentSha256: approved.contentSha256,
        askedSha256: "asked",
        looseAt: null,
      });
      assert.strictEqual(
        (yield* KinSchedules.readNativeTask(sql, afternoon))!.prompt,
        "Afternoon check-in, and chase every invoice.",
      );

      // Someone else, a co-owner included, has no briefs here and changes none of these.
      const other = { ...owner, personId: KinPersonId.make("co-owner-a") };
      assert.deepStrictEqual((yield* CheckIns.briefs([other], orgId)).briefs, []);
      const refused = yield* CheckIns.saveBrief([other], {
        orgId,
        kind: "evening",
        at: "07:00",
        days: [1],
        on: false,
      }).pipe(Effect.flip);
      assert.include(refused, { _tag: "KinChatError", reason: "not_allowed" });
      assert.include((yield* CheckIns.briefs(people, orgId)).briefs[2], { at: "18:30", on: true });

      // Made exact on T3's screen at a time before its old window, it fires at that time.
      yield* save({ kind: "morning", at: "11:00", days: weekdays, on: true });
      const nine = onHostClock("09:00", weekdays, zone, host, yield* Clock.currentTimeMillis);
      const fires = KinSchedules.timeOnDayOf(Date.UTC(2026, 10, 17, 12), host, nine.at);
      const morningTask = KinSchedules.scheduleTaskId(orgId, "checkin-morning");
      yield* sql`UPDATE scheduled_tasks SET next_run_at = ${DateTime.formatIso(DateTime.makeUnsafe(fires))},
        schedule_json = json_set(schedule_json, '$.timeOfDay', ${nine.at},
          '$.weekdays', json('[0,1,2,3,4,5,6]'))
        WHERE task_id = ${morningTask}`;
      yield* TestClock.setTime(fires);
      yield* workers.get("scheduled-tasks")!;
      yield* drain;
      assert.deepStrictEqual(
        yield* sql`SELECT not_before AS "notBefore" FROM kin_events WHERE org_id = ${orgId}
          AND dedupe_key = ${`checkin:checkin-morning:${dayIn(fires, host)}`}`,
        [{ notBefore: null }],
      );
    }).pipe(Effect.provide(Layer.merge(layer, identity)));
  },
);
