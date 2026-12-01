import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  KinAgentId,
  KinOrgId,
  KinWakeupId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ClaudeAgentSdkQuerySession } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import { KinCacheSessions } from "./cacheSessions.ts";
import type { CachePart } from "./cacheParts.ts";

const orgId = KinOrgId.make("tidewater");
const agentId = KinAgentId.make("zoya");
const threadId = ThreadId.make("kin:tidewater");
const model = "claude-haiku-5-5";
const headers = { Authorization: "Bearer invented-fixture" };

const layer = Layer.merge(KinCacheSessions.layer, makeMigratedSqliteLayer());

it.effect.each([
  [
    "keeps the normal queue acknowledgement, live observations and selected model distinct",
    threadId,
  ],
  ["a fork turn records no keep-warm template", ThreadId.make("kin:owner-fork:tidewater")],
] as const)("%s", ([, threadId]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cache = yield* KinCacheSessions;
    const at = "1970-01-01T00:00:00.000Z";
    const disposable = threadId.startsWith("kin:owner-fork:");
    yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
      VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', 'owner', ${at})`;
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
      VALUES (${agentId}, ${orgId}, 'Zoya', 'lead', 'rhea', ${at})`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES ('rhea-zoya', ${orgId}, 'direct', 'rhea-zoya', 0, ${at})`;
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
      VALUES (${agentId}, ${orgId}, 'Zoya', 0, '{}', '[]', 'rhea-zoya')`;

    const message = {
      type: "stream_event",
      event: {
        type: "message_start",
        message: { usage: { input_tokens: 1, cache_read_input_tokens: 31_000 } },
      },
      session_id: "native",
      parent_tool_use_id: null,
    } as SDKMessage;
    const unused = Effect.die("not used by this test");
    const query = yield* cache.observeQuery(
      {
        options: {
          sessionId: "native",
          ...(disposable ? { resume: "clean", forkSession: true as const } : {}),
          model,
          permissionMode: "default",
          tools: [],
          mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/kin/mcp", headers } },
        },
        threadId,
        seat: "owner",
        block: {
          type: "text",
          text: "Fixture instructions",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      },
      DEFAULT_SERVER_SETTINGS,
      {
        offer: (_message, queued) => Effect.sync(() => queued?.()),
        messages: Stream.make(
          { ...message, event: { type: "message_start" } } as SDKMessage,
          message,
        ),
        setModel: () => Effect.void,
        applyFlagSettings: () => unused,
        setPermissionMode: () => unused,
        renameSession: () => unused,
        stopTask: () => unused,
        backgroundTasks: () => unused,
        mcpServerStatus: unused,
        readMcpResource: () => unused,
        mcpAuthenticate: () => unused,
        mcpSubmitOAuthCallbackUrl: () => unused,
        reconnectMcpServer: () => unused,
        callMcpTool: () => unused,
        listPermissionRules: unused,
        interrupt: unused,
        close: unused,
      } satisfies ClaudeAgentSdkQuerySession,
    );
    yield* cache.observeList(
      {
        environmentId: EnvironmentId.make("tidewater"),
        requestNamespace: "fixture",
        issuedAt: 0,
        client: undefined,
        capabilities: new Set(),
        thread: {
          threadId,
          providerSessionId: "provider-fixture",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        },
      },
      headers.Authorization,
      "fixture-roster",
      "fixture-up-front",
    );
    const request = Effect.fn("CacheSessionsTest.offer")(function* (wakeupId: KinWakeupId) {
      const timestamp = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id)
        VALUES (${wakeupId}, ${orgId}, ${agentId}, ${model}, ${timestamp}, ${timestamp}, 'completed', '[]', ${threadId})`;
      let queued = false;
      yield* query.offer(
        {
          type: "user",
          message: { role: "user", content: "Ready?" },
          session_id: "native",
          parent_tool_use_id: null,
        },
        () => {
          queued = true;
        },
      );
      yield* Stream.runDrain(query.messages);
      const firstRead = yield* cache.recordTurn({
        orgId,
        agentId,
        wakeupId,
        threadId,
        lastRequestAt: timestamp,
      });
      assert.strictEqual(firstRead, disposable ? 31_000 : undefined);
      return queued;
    });
    assert.isTrue(yield* request(KinWakeupId.make("first")));
    if (disposable) {
      assert.deepStrictEqual(yield* sql`SELECT * FROM kin_cache_parts`, []);
      return;
    }
    yield* TestClock.adjust("50 minutes");
    yield* request(KinWakeupId.make("second"));
    yield* TestClock.adjust("15 minutes");
    cache.prune(yield* Clock.currentTimeMillis);
    yield* request(KinWakeupId.make("third"));
    const [part] = yield* sql<
      CachePart & { at: number }
    >`SELECT fingerprint, org_id AS "orgId", agent_id AS "agentId",
      model, seat, last_request_at AS at FROM kin_cache_parts`;
    assert.isDefined(part);
    assert.equal(part!.at, yield* Clock.currentTimeMillis);
    assert.isDefined(cache.current(part!, "{}", DEFAULT_SERVER_SETTINGS));
    yield* query.setModel("another-claude-model");
    assert.isUndefined(cache.current(part!, "{}", DEFAULT_SERVER_SETTINGS));
    yield* request(KinWakeupId.make("different-model"));
    const rows = yield* sql<{ model: string }>`SELECT model FROM kin_cache_parts ORDER BY model`;
    assert.deepEqual(
      rows.map((row) => row.model),
      ["another-claude-model", model],
    );
  }).pipe(Effect.provide(layer)),
);

const unusedQuery = Effect.die("not used by this test");
const warmQuery = (read: number): ClaudeAgentSdkQuerySession => ({
  offer: (_message, queued) => Effect.sync(() => queued?.()),
  messages: Stream.make({
    type: "stream_event",
    event: {
      type: "message_start",
      message: { usage: { input_tokens: 1, cache_read_input_tokens: read } },
    },
    session_id: "native",
    parent_tool_use_id: null,
  } as SDKMessage),
  setModel: () => Effect.void,
  applyFlagSettings: () => unusedQuery,
  setPermissionMode: () => unusedQuery,
  renameSession: () => unusedQuery,
  stopTask: () => unusedQuery,
  backgroundTasks: () => unusedQuery,
  mcpServerStatus: unusedQuery,
  readMcpResource: () => unusedQuery,
  mcpAuthenticate: () => unusedQuery,
  mcpSubmitOAuthCallbackUrl: () => unusedQuery,
  reconnectMcpServer: () => unusedQuery,
  callMcpTool: () => unusedQuery,
  listPermissionRules: unusedQuery,
  interrupt: unusedQuery,
  close: unusedQuery,
});

const ownerTools = ["Bash", "Read", "Edit", "Write", "WebSearch", "ToolSearch"];
const fixtureBlock = {
  type: "text" as const,
  text: "Fixture instructions",
  cache_control: { type: "ephemeral" as const, ttl: "1h" as const },
};

/** One company, Tidewater Freight, with an engineering lead and a finance lead. */
const seedTwoLeads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = "1970-01-01T00:00:00.000Z";
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
    VALUES ('rhea', ${orgId}, 'rhea', 'Rhea', 'owner', ${at})`;
  for (const [id, name, domain] of [
    ["zoya", "Zoya", "engineering"],
    ["mika", "Mika", "finance"],
  ] as const) {
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
      VALUES (${id}, ${orgId}, ${name}, 'lead', 'rhea', ${at})`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES (${`rhea-${id}`}, ${orgId}, 'direct', ${`rhea-${id}`}, 0, ${at})`;
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id, domain)
      VALUES (${id}, ${orgId}, ${name}, 0, '{}', '[]', ${`rhea-${id}`}, ${domain})`;
  }
});

let turns = 0;
/** One completed turn on `thread`: its launch, the tool list its endpoint served, and its record. */
const turnOn = Effect.fn("CacheSessionsTest.turnOn")(function* (input: {
  readonly agent: string;
  readonly thread: string;
  readonly roster: string;
  readonly upFront?: string;
  readonly seat?: CachePart["seat"];
  readonly model?: string;
  readonly block?: typeof fixtureBlock;
  readonly tools?: ReadonlyArray<string>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const cache = yield* KinCacheSessions;
  const agent = KinAgentId.make(input.agent);
  const thread = ThreadId.make(input.thread);
  const turnModel = input.model ?? model;
  const query = yield* cache.observeQuery(
    {
      options: {
        sessionId: "native",
        model: turnModel,
        permissionMode: "default",
        tools: [...(input.tools ?? ownerTools)],
        mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/kin/mcp", headers } },
      },
      threadId: thread,
      seat: input.seat ?? "owner",
      block: input.block ?? fixtureBlock,
    },
    DEFAULT_SERVER_SETTINGS,
    warmQuery(31_000),
  );
  yield* cache.observeList(
    {
      environmentId: EnvironmentId.make("tidewater"),
      requestNamespace: "fixture",
      issuedAt: 0,
      client: undefined,
      capabilities: new Set(),
      thread: {
        threadId: thread,
        providerSessionId: `provider-${input.thread}`,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      },
    },
    headers.Authorization,
    input.roster,
    input.upFront ?? "up-front",
  );
  const wakeupId = KinWakeupId.make(`turn-${++turns}`);
  const timestamp = yield* Clock.currentTimeMillis;
  yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, ended_at, status, event_ids, thread_id)
    VALUES (${wakeupId}, ${orgId}, ${agent}, ${turnModel}, ${timestamp}, ${timestamp}, 'completed', '[]', ${thread})`;
  yield* query.offer({
    type: "user",
    message: { role: "user", content: "Ready?" },
    session_id: "native",
    parent_tool_use_id: null,
  });
  yield* Stream.runDrain(query.messages);
  yield* cache.recordTurn({
    orgId,
    agentId: agent,
    wakeupId,
    threadId: thread,
    lastRequestAt: timestamp,
  });
  const [stamped] = yield* sql<{ fingerprint: string }>`SELECT cache_part AS fingerprint
    FROM kin_wakeups WHERE wakeup_id = ${wakeupId}`;
  return stamped!.fingerprint;
});

const partRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<CachePart>`SELECT fingerprint, org_id AS "orgId", agent_id AS "agentId",
    model, seat FROM kin_cache_parts ORDER BY fingerprint`;
});

it.effect("two owner-seat agents of one company on one model share one part and one template", () =>
  Effect.gen(function* () {
    yield* seedTwoLeads;
    const cache = yield* KinCacheSessions;
    // Their deferred tools differ, so the full served lists differ; the up-front list does not.
    const engineering = yield* turnOn({
      agent: "zoya",
      thread: "kin:owner-chat:zoya",
      roster: "roster-engineering",
    });
    yield* TestClock.adjust("2 minutes");
    const finance = yield* turnOn({
      agent: "mika",
      thread: "kin:owner-chat:mika",
      roster: "roster-finance",
    });
    assert.strictEqual(finance, engineering);
    const rows = yield* partRows;
    assert.deepStrictEqual(
      rows.map(({ agentId, seat }) => ({ agentId, seat })),
      [{ agentId: "mika", seat: "owner" }],
    );
    const shared = cache.current(rows[0]!, "{}", DEFAULT_SERVER_SETTINGS);
    assert.strictEqual(shared?.scope.thread.threadId, "kin:owner-chat:mika");
    assert.strictEqual(shared?.sha, "roster-finance");
    // Compaction still resumes each chat with its own launch and tool list.
    const own = cache.current(
      rows[0]!,
      "{}",
      DEFAULT_SERVER_SETTINGS,
      ThreadId.make("kin:owner-chat:zoya"),
    );
    assert.strictEqual(own?.scope.thread.threadId, "kin:owner-chat:zoya");
    assert.strictEqual(own?.sha, "roster-engineering");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a different seat, model, block, native tools or up-front list gives a different part",
  () =>
    Effect.gen(function* () {
      yield* seedTwoLeads;
      const base = { agent: "zoya", roster: "roster-engineering" };
      const parts = [
        yield* turnOn({ ...base, thread: "kin:owner-chat:base" }),
        yield* turnOn({ ...base, thread: "kin-shared:seat", seat: "confined" }),
        yield* turnOn({ ...base, thread: "kin:owner-chat:model", model: "claude-sonnet-5-5" }),
        yield* turnOn({
          ...base,
          thread: "kin:owner-chat:block",
          block: { ...fixtureBlock, text: "Other fixture instructions" },
        }),
        yield* turnOn({ ...base, thread: "kin:owner-chat:tools", tools: ["ToolSearch"] }),
        yield* turnOn({ ...base, thread: "kin:owner-chat:up-front", upFront: "other-up-front" }),
      ];
      assert.strictEqual(new Set(parts).size, parts.length);
      assert.strictEqual((yield* partRows).length, parts.length);
    }).pipe(Effect.provide(layer)),
);

it.effect("the shared part's template is the latest turn's", () =>
  Effect.gen(function* () {
    yield* seedTwoLeads;
    const cache = yield* KinCacheSessions;
    for (const [agent, roster] of [
      ["zoya", "roster-engineering"],
      ["mika", "roster-finance"],
      ["zoya", "roster-engineering"],
    ] as const) {
      yield* turnOn({ agent, thread: `kin:owner-chat:${agent}`, roster });
      yield* TestClock.adjust("2 minutes");
    }
    const [part, ...others] = yield* partRows;
    assert.deepStrictEqual(others, []);
    assert.strictEqual(part?.agentId, "zoya");
    const latest = cache.current(part!, "{}", DEFAULT_SERVER_SETTINGS);
    assert.strictEqual(latest?.scope.thread.threadId, "kin:owner-chat:zoya");
    assert.strictEqual(latest?.part.agentId, "zoya");
  }).pipe(Effect.provide(layer)),
);
