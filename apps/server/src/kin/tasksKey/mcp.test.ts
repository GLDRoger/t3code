import * as KinShell from "../shell/KinShell.ts";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { assert, expect, it } from "@effect/vitest";
import { Tool } from "effect/ai";
import {
  AuthKinTasksScope,
  EnvironmentId,
  KIN_MEMORY_CHANGES_CARD,
  KinAgentId,
  KinChatId,
  KinMemoryChangeCard,
  KinMessageId,
  KinRecordKey,
  KinWidgetId,
  MemoryItemHead,
  KinPersonId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { EnvironmentAuth } from "../../auth/EnvironmentAuth.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { McpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as MemoryChanges from "../memory/MemoryChanges.ts";
import { authorise, fingerprint, retireLabels } from "../memory/sensitivity.ts";
import * as People from "../people/KinPeople.ts";
import * as Watches from "../watches/KinWatches.ts";
import { watchReader } from "../watches/readRpcs.ts";
import { taskNewsBanner } from "../work/assignNotices.ts";
import { setBudget } from "../work/budgets.ts";
import * as Docs from "../work/docs.ts";
import * as Goals from "../work/goals.ts";
import * as Clients from "../work/ownerClients.ts";
import * as OwnerDocs from "../work/ownerDocs.ts";
import * as MoneyAnswers from "../work/ownerMoneyAnswers.ts";
import * as Work from "../work/ownerWork.ts";
import { presetList } from "../work/registers.ts";
import { page as commentsPage, projectNote } from "../work/workComments.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinServer, type Services } from "../KinServer.ts";
import { type CreateInput, KinRecords } from "../work/KinRecords.ts";
import * as KinTasksKeyMcp from "./mcp.ts";
import { layer, team } from "./tasksKey.testkit.ts";
import * as TasksKeys from "./TasksKeys.ts";

const decodeTools = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            annotations: Schema.Struct({
              readOnlyHint: Schema.Boolean,
              destructiveHint: Schema.Boolean,
              idempotentHint: Schema.Boolean,
              openWorldHint: Schema.Boolean,
            }),
          }),
        ),
      }),
    }),
  ),
);
const initialize = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "invented-agent", version: "1" },
};

const endpoint = Effect.fn("test.keyEndpoint")(function* (
  services: Context.Context<Services>,
  store: SessionStore["Service"],
) {
  const routes = KinTasksKeyMcp.layer.pipe(
    Layer.provide(
      Layer.succeed(KinServer, {
        taskCardUpdater: Layer.empty,
        services: Option.some(services),
        subscribeForViewer: Option.none(),
      }),
    ),
    Layer.provide(Layer.succeed(SessionStore, store)),
    Layer.provide(
      Layer.mock(ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
      }),
    ),
    Layer.provide(Layer.mock(McpSessionRegistry)({})),
    Layer.provide(ServerSettings.layerTest()),
  );
  const http = yield* HttpRouter.toHttpEffect(routes);
  const call = Effect.fn("test.call")(function* (input: {
    readonly token?: string;
    readonly method: string;
    readonly params: unknown;
    readonly session?: string;
    readonly origin?: string;
  }) {
    const sent = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
    yield* HttpEffect.toHandled(http, (_request, response) =>
      Deferred.succeed(sent, response),
    ).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request("http://localhost/kin/you/mcp", {
            method: "POST",
            headers: {
              ...(input.token === undefined ? {} : { authorization: `Bearer ${input.token}` }),
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...(input.session === undefined ? {} : { "mcp-session-id": input.session }),
              ...(input.origin === undefined ? {} : { origin: input.origin }),
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: input.method,
              params: input.params,
            }),
          }),
        ),
      ),
      Effect.exit,
    );
    return yield* Deferred.await(sent);
  });
  const text = (response: HttpServerResponse.HttpServerResponse) =>
    Effect.promise(() => HttpServerResponse.toWeb(response).text());
  return { call, text };
});

const reachEndpoint = Effect.gen(function* () {
  const services = yield* Effect.context<SqlClient.SqlClient | KinIdentity | KinRecords>();
  const { call, text } = yield* endpoint(
    services as unknown as Context.Context<Services>,
    yield* SessionStore,
  );
  return Effect.fnUntraced(function* (token: string) {
    const opened = yield* call({ token, method: "initialize", params: initialize });
    assert.strictEqual(opened.status, 200);
    const session = opened.headers["mcp-session-id"];
    if (session === undefined) return yield* Effect.die("MCP initialize returned no session id");
    return Effect.fnUntraced(function* (method: string, params: unknown) {
      return yield* text(yield* call({ token, method, params, session }));
    });
  });
});

it.effect("a default coding agent key lists exactly the task tools", () =>
  Effect.gen(function* () {
    const { orgId, rhea } = yield* team;
    const { secret } = yield* TasksKeys.issue(rhea.app, { orgId });
    const connect = yield* reachEndpoint;
    const request = yield* connect(secret);
    const listed = decodeTools(yield* request("tools/list", { reach: "everything" }));
    assert.sameMembers(
      listed.result.tools.map((tool) => tool.name),
      [
        "comment_on_task",
        "create_task",
        "get_task",
        "hand_over_tasks",
        "hand_task_back",
        "list_my_tasks",
        "list_tasks",
        "nudge_task",
        "set_task_state",
        "tick_task_step",
        "update_task",
      ],
    );
    const task = yield* request("tools/call", {
      name: "create_task",
      arguments: { title: "Invented: count chairs" },
    });
    assert.include(task, '"title":"Invented: count chairs"');
  }).pipe(Effect.provide(layer)),
);

it.effect("a tasks key sees wider tools as unknown, even when called directly", () =>
  Effect.gen(function* () {
    const { orgId, rhea } = yield* team;
    const { secret } = yield* TasksKeys.issue(rhea.app, { orgId });
    const connect = yield* reachEndpoint;
    const request = yield* connect(secret);
    const unknown = "no_such_tool";
    const missing = yield* request("tools/call", { name: unknown, arguments: {} });
    for (const name of [
      "ask_agent",
      "create_client",
      "find",
      "list_people",
      "money_summary",
      "undo_memory_change",
    ]) {
      const refused = yield* request("tools/call", { name, arguments: {}, reach: "everything" });
      assert.strictEqual(refused.replaceAll(name, unknown), missing);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("a key row written by the old issuer still lists and calls wide tools", () =>
  Effect.gen(function* () {
    const { orgId, rhea } = yield* team;
    const issued = yield* (yield* EnvironmentAuth).issueSession({
      subject: TasksKeys.KIN_TASKS_KEY_SUBJECT,
      scopes: [AuthKinTasksScope],
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_tasks_keys (session_id, org_id, person_id, label, created_at,
        expires_at, made_by_session_id)
      VALUES (${issued.sessionId}, ${orgId}, ${rhea.personId}, 'Invented terminal', 0,
        ${issued.expiresAt.epochMilliseconds}, ${rhea.app.sessionId})`;
    const connect = yield* reachEndpoint;
    const request = yield* connect(issued.token);
    const listed = decodeTools(yield* request("tools/list", {}));
    assert.sameMembers(
      listed.result.tools.map((tool) => tool.name),
      KinTasksKeyMcp.TASKS_KEY_TOOLS,
    );
    const result = yield* request("tools/call", { name: "list_people", arguments: {} });
    assert.include(result, '"name":"Zoya"');
    assert.deepInclude((yield* TasksKeys.list(rhea.app, { orgId })).keys[0], {
      sessionId: issued.sessionId,
      reach: "everything",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "the endpoint serves its tools to a live key, money and memory only to whom they open, and drops it mid-session once revoked",
  () =>
    Effect.gen(function* () {
      const { orgId, zoya, rhea } = yield* team;
      const records = yield* KinRecords;
      yield* records.create(
        orgId,
        {
          actor: { _tag: "person", personId: rhea.personId },
          via: "owner",
          askedBy: rhea.personId,
        },
        {
          originKey: "hall",
          title: "Invented: book the hall",
          owner: { _tag: "person", personId: zoya.personId },
        },
      );
      // Each key check verifies the session once: a count of them is a count of checks.
      const store = yield* SessionStore;
      let verified = 0;
      const counted = SessionStore.of({
        ...store,
        verify: (token) => Effect.sync(() => verified++).pipe(Effect.andThen(store.verify(token))),
      });
      // What the tools read through: Kin's services, as the running server holds them.
      const services = Context.add(
        yield* Effect.context<SqlClient.SqlClient | KinIdentity | KinRecords>(),
        SessionStore,
        counted,
      ) as Context.Context<
        SqlClient.SqlClient | KinIdentity | KinRecords | SessionStore
      > as unknown as Context.Context<Services>;
      const { call, text } = yield* endpoint(services, counted);

      // Nothing but a live key gets in: no token, the owner's full session, a teammate's app.
      const full = (yield* (yield* EnvironmentAuth).issueSession({})).token;
      for (const token of [undefined, full, zoya.token, "not-a-key"])
        assert.strictEqual(
          (yield* call({
            ...(token === undefined ? {} : { token }),
            method: "initialize",
            params: initialize,
          })).status,
          401,
        );
      const issued = yield* TasksKeys.issue(zoya.app, { orgId, reach: "everything" });
      // A browser page can't use it either.
      assert.strictEqual(
        (yield* call({
          token: issued.secret,
          method: "initialize",
          params: initialize,
          origin: "https://elsewhere.invalid",
        })).status,
        403,
      );
      const opened = yield* call({
        token: issued.secret,
        method: "initialize",
        params: initialize,
      });
      assert.strictEqual(opened.status, 200);
      const session = opened.headers["mcp-session-id"];
      const toolsOf = Effect.fn("test.toolsOf")(function* (token: string) {
        const started = yield* call({ token, method: "initialize", params: initialize });
        const id = started.headers["mcp-session-id"];
        const listed = yield* call({
          token,
          method: "tools/list",
          params: {},
          ...(id === undefined ? {} : { session: id }),
        });
        return Object.fromEntries(
          decodeTools(yield* text(listed)).result.tools.map(({ name, annotations }) => [
            name,
            {
              readOnly: annotations.readOnlyHint,
              destructive: annotations.destructiveHint,
              idempotent: annotations.idempotentHint,
              openWorld: annotations.openWorldHint,
            },
          ]),
        );
      });
      // A person's own terminal client asks before a call by these. Memory undo ends the share
      // that admitted the original call.
      const read = { readOnly: true, destructive: false, idempotent: true, openWorld: false };
      const write = { readOnly: false, destructive: false, idempotent: true, openWorld: false };
      const everyone = {
        list_people: read,
        list_tasks: read,
        create_task: write,
        update_task: write,
        list_my_tasks: read,
        get_task: read,
        comment_on_task: write,
        set_task_state: write,
        tick_task_step: write,
        hand_task_back: write,
        nudge_task: write,
        hand_over_tasks: write,
        add_link: write,
        restart_watch: write,
        find: read,
        open_project: read,
        open_client: read,
        read_doc: read,
        list_lists: read,
        list_entries: read,
        add_entry: write,
        update_entry: write,
        read_numbers: read,
        record_number: write,
        list_waiting: read,
        ask_agent: write,
      };
      // A new teammate has Clients and Docs, so Zoya's key lists their tools; she has no Money or
      // Memory and makes no projects, so it lists none of theirs.
      const places = {
        create_client: write,
        update_client: write,
        log_contact: write,
        list_deals: read,
        create_deal: write,
        update_deal: write,
        add_promise: write,
        close_promise: write,
        write_doc: write,
      };
      assert.deepStrictEqual(yield* toolsOf(issued.secret), { ...everyone, ...places });
      const owners = yield* TasksKeys.issue(rhea.app, { orgId, reach: "everything" });
      assert.deepStrictEqual(yield* toolsOf(owners.secret), {
        ...everyone,
        ...places,
        set_project_note: write,
        restore_doc_version: write,
        save_goal: write,
        create_project: write,
        update_project: write,
        list_invoices: read,
        open_invoice: read,
        draft_invoice: write,
        money_summary: read,
        budgets: read,
        undo_memory_change: { ...write, idempotent: false },
        search_memory: read,
      });
      assert.deepStrictEqual(
        Object.keys(yield* toolsOf(owners.secret)).toSorted(),
        KinTasksKeyMcp.TASKS_KEY_TOOLS.toSorted(),
      );
      const sql = yield* SqlClient.SqlClient;
      const setShell = (rev: number, on: boolean) =>
        KinShell.KinShell.use((shell) =>
          shell.set(
            orgId,
            rhea.personId,
            rev,
            ["clients", "invoices", "money"].map((id) => ({ id, on })),
          ),
        ).pipe(
          Effect.provide(KinShell.layer),
          Effect.provideService(KinRefreshObserver, { touch: () => Effect.void }),
        );
      yield* setShell(0, false);
      const ownerTools = yield* toolsOf(owners.secret);
      assert.notProperty(ownerTools, "money_summary");
      assert.notProperty(ownerTools, "open_project");
      assert.notProperty(ownerTools, "open_client");
      for (const name of ["create_project", "create_client", "list_invoices"])
        assert.notProperty(ownerTools, name);
      assert.property(ownerTools, "find");
      // Called anyway, a tool of a section that is off answers as one that isn't there.
      const calls = [
        ["money_summary", {}],
        ["open_client", { key: "C-3" }],
        ["open_project", { key: "P-3" }],
        ["create_project", { title: "Invented" }],
        ["create_client", { name: "Invented" }],
        ["list_invoices", {}],
      ] as const;
      const ownerCall = Effect.fn("test.ownerCall")(function* (name: string, args: object) {
        const started = yield* call({
          token: owners.secret,
          method: "initialize",
          params: initialize,
        });
        const session = started.headers["mcp-session-id"];
        return yield* text(
          yield* call({
            token: owners.secret,
            method: "tools/call",
            params: { name, arguments: args },
            ...(session === undefined ? {} : { session }),
          }),
        );
      });
      const notThere = yield* ownerCall("no_such_tool", {});
      for (const [name, args] of calls)
        assert.strictEqual(
          (yield* ownerCall(name, args)).replaceAll(name, "no_such_tool"),
          notThere,
        );
      const started = yield* call({
        token: owners.secret,
        method: "initialize",
        params: initialize,
      });
      for (const kind of ["clients", "projects"]) {
        const session = started.headers["mcp-session-id"];
        const body = yield* text(
          yield* call({
            token: owners.secret,
            method: "tools/call",
            params: { name: "find", arguments: { kind, text: "Invented" } },
            ...(session === undefined ? {} : { session }),
          }),
        );
        assert.include(body, `"${kind}":[]`);
      }
      yield* setShell(1, true);
      // And called anyway, they answer as tools that aren't there.
      const unknown = yield* text(
        yield* call({
          token: issued.secret,
          method: "tools/call",
          params: { name: "no_such_tool", arguments: {} },
          ...(session === undefined ? {} : { session }),
        }),
      );
      for (const [name, args] of [
        ["money_summary", {}],
        ["search_memory", { text: "kiln" }],
        ["create_project", { title: "Invented: kiln" }],
        ["list_invoices", {}],
      ] as const) {
        const refused = yield* text(
          yield* call({
            token: issued.secret,
            method: "tools/call",
            params: { name, arguments: args },
            ...(session === undefined ? {} : { session }),
          }),
        );
        assert.include(refused, `"error"`);
        assert.notInclude(refused, "owed");
        assert.strictEqual(refused.replaceAll(name, "no_such_tool"), unknown);
      }
      const made = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM kin_records
        WHERE title = 'Invented: kiln'`;
      assert.strictEqual(made[0]?.n, 0);
      // Rhea's key over the endpoint: a wrong kind, another company's entry and one never there
      // all answer the same; text a reader can't see is gone; and no read writes business data.
      const writer = {
        actor: { _tag: "person" as const, personId: rhea.personId },
        via: "owner" as const,
        askedBy: rhea.personId,
      };
      const make = (originKey: string, fields: Partial<CreateInput>) =>
        records
          .create(orgId, writer, {
            originKey,
            title: `Invented ${originKey}`,
            owner: { _tag: "person", personId: rhea.personId },
            ...fields,
          })
          .pipe(Effect.map(({ row }) => row));
      const client = yield* make("Lan\u200Bterns", { list: "clients" });
      const project = yield* make("launch", { list: "projects", partyId: client.recordId });
      yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
        VALUES ('other-company', 'Invented other', '1970-01-01')`;
      yield* sql`CREATE TEMP TABLE elsewhere AS SELECT * FROM kin_records
        WHERE record_id = ${client.recordId}`;
      yield* sql`UPDATE elsewhere SET org_id = 'other-company', record_id = 'elsewhere-1',
        key = 'C-77', origin_key = 'elsewhere'`;
      // Another company's row only, without the rest of that company around it.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`INSERT INTO kin_records SELECT * FROM elsewhere`;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`DROP TABLE elsewhere`;
      const ownersOpened = yield* call({
        token: owners.secret,
        method: "initialize",
        params: initialize,
      });
      const ownersSession = ownersOpened.headers["mcp-session-id"];
      const tool = Effect.fn("test.tool")(function* (name: string, args: object) {
        return yield* text(
          yield* call({
            token: owners.secret,
            method: "tools/call",
            params: { name, arguments: args },
            ...(ownersSession === undefined ? {} : { session: ownersSession }),
          }),
        );
      });
      const writes = sql<{ n: number }>`SELECT total_changes() AS n`.pipe(
        Effect.map(([row]) => row?.n ?? 0),
      );
      // Admission's own bookkeeping, `last_used_at` at most once a minute, is the one write.
      const [used] = yield* sql<{ at: number | null }>`SELECT last_used_at AS at
        FROM kin_tasks_keys WHERE session_id = ${owners.key.sessionId}`;
      assert.isNotNull(used?.at ?? null);
      for (const [name, wrong, never] of [
        ["open_project", client.key, "P-999"],
        ["open_client", project.key, "C-999"],
        ["open_client", "C-77", "C-999"],
        ["read_doc", client.key, "D-999"],
        ["read_doc", "C-77", "D-999"],
      ] as const) {
        const before = yield* writes;
        const answered = yield* tool(name, { key: wrong });
        assert.include(answered, "Not found.");
        assert.strictEqual(answered, yield* tool(name, { key: never }));
        assert.strictEqual(yield* writes, before);
      }
      for (const [name, args] of [
        ["open_client", { key: client.key }],
        ["open_project", { key: project.key }],
        ["find", { kind: "clients" }],
        ["find", { kind: "projects" }],
        ["find", { kind: "docs" }],
        ["money_summary", {}],
        ["search_memory", { text: "kiln" }],
        ["list_my_tasks", {}],
      ] as const) {
        const before = yield* writes;
        const answered = yield* tool(name, args);
        assert.notInclude(answered, "\u200B");
        assert.notInclude(answered, "\\u200b");
        assert.strictEqual(yield* writes, before);
        if (name === "open_client") assert.include(answered, "Invented Lanterns");
      }

      const checked = verified;
      const mine = yield* call({
        token: issued.secret,
        method: "tools/call",
        params: { name: "list_my_tasks", arguments: {} },
        ...(session === undefined ? {} : { session }),
      });
      assert.strictEqual(mine.status, 200);
      assert.strictEqual(verified - checked, 1);
      assert.include(yield* text(mine), "Invented: book the hall");

      yield* TasksKeys.revoke(zoya.app, { orgId, sessionId: issued.key.sessionId });
      const after = yield* call({
        token: issued.secret,
        method: "tools/call",
        params: { name: "list_my_tasks", arguments: {} },
        ...(session === undefined ? {} : { session }),
      });
      assert.strictEqual(after.status, 401);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("the connecting agent is told what stays a tap in Kin, and no tool offers to mark a deal lost", () => {
  // The six groups are tried through a key in reach.test.ts; this is the one line that says so.
  for (const place of [
    "a card",
    "money or mail out",
    "Settings → Team",
    "deleting or archiving",
    "ask_agent",
  ])
    assert.include(KinTasksKeyMcp.TASKS_KEY_INSTRUCTIONS, place);
  const updateDeal = KinTasksKeyMcp.TasksKeyToolkit.tools.update_deal;
  assert.notInclude(JSON.stringify(Tool.getJsonSchema(updateDeal)), '"lost"');
  assert.include(
    Tool.getDescription(updateDeal) ?? "",
    "Marking a deal lost is done in Avalon Flow.",
  );
});

const decodeSavedKey = Schema.decodeUnknownSync(Schema.Struct({ key: KinRecordKey }));
const decodeMemoryHead = Schema.decodeUnknownSync(MemoryItemHead);
const encodeMemoryCard = Schema.encodeSync(KinMemoryChangeCard);
const wireResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.Struct({
        isError: Schema.optional(Schema.Boolean),
        structuredContent: Schema.optional(Schema.Unknown),
        content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
      }),
    }),
  ),
);
const toolResult = (reply: string) => {
  const { result } = wireResult(reply);
  const plain = result.content[0]?.text;
  const structuredContent =
    result.structuredContent ?? (plain === undefined ? undefined : JSON.parse(plain));
  return { ...result, structuredContent };
};

const roundTwo = Effect.gen(function* () {
  const { orgId, rhea, zoya, arjun } = yield* team;
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionStore;
  const identity = yield* KinIdentity;
  const people = yield* People.KinPeople;
  const records = yield* KinRecords;
  const repo = yield* Repository.KinChatRepository;
  const memory = yield* MemoryChanges.KinMemoryChanges;
  const join = Effect.fn("test.joinRoundTwo")(function* (displayName: string) {
    const invite = yield* people.createInvite(rhea.app, { orgId, displayName });
    const joined = yield* people.accept({ secret: invite.secret });
    return { personId: joined.person.personId, app: yield* sessions.verify(joined.accessToken) };
  });
  const meera = yield* join("Meera");
  const dev = yield* join("Dev Malhotra");
  yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = ${meera.personId}`;
  yield* sql`UPDATE kin_people SET display_name = 'Zoya Sheikh', sees_money = 1, sees_clients = 1
    WHERE person_id = ${zoya.personId}`;
  const services = (yield* Effect.context<
    SqlClient.SqlClient | KinIdentity | KinRecords | SessionStore | MemoryChanges.KinMemoryChanges
  >()) as unknown as Context.Context<Services>;
  const { call, text } = yield* endpoint(services, sessions);
  const connect = Effect.fn("test.keyConnect")(function* (one: typeof rhea) {
    const issued = yield* TasksKeys.issue(one.app, {
      orgId,
      label: "Invented terminal",
      reach: "everything",
    });
    const token = issued.secret;
    const start = yield* call({ token, method: "initialize", params: initialize });
    const session = start.headers["mcp-session-id"];
    assert.strictEqual(start.status, 200);
    const use = Effect.fn("test.keyTool")(function* (name: string, args: object = {}) {
      return toolResult(
        yield* text(
          yield* call({
            token,
            method: "tools/call",
            params: { name, arguments: args },
            ...(session === undefined ? {} : { session }),
          }),
        ),
      );
    });
    return { use, sessionId: issued.key.sessionId, app: yield* identity.resolve(one.app) };
  });
  const person = (personId: KinPersonId) => ({ _tag: "person", personId }) as const;
  const writer = { ...Work.ownerWriter(identity.owner), actor: person(identity.owner.personId) };
  const make = (title: string, fields: Partial<CreateInput> = {}) =>
    records
      .create(orgId, writer, {
        originKey: title,
        title,
        owner: writer.actor,
        ...fields,
      })
      .pipe(Effect.map(({ row }) => ({ ...row, key: KinRecordKey.make(row.key) })));
  const authored = Effect.fn("test.codingAgentChange")(function* (
    row: { readonly recordId: string },
    sessionId: string,
    kind = "updated",
  ) {
    const entries = yield* sql<{ id: string }>`SELECT coding_agent_key AS id
      FROM kin_record_changes WHERE org_id = ${orgId} AND record_id = ${row.recordId}
        AND kind = ${kind} AND coding_agent_key IS NOT NULL ORDER BY seq`;
    assert.deepStrictEqual(entries, [{ id: sessionId }]);
  });
  return {
    orgId,
    sql,
    records,
    repo,
    memory,
    writer,
    person,
    make,
    authored,
    rhea: yield* connect(rhea),
    meera: yield* connect(meera),
    dev: yield* connect(dev),
    zoya: yield* connect(zoya),
    arjun: yield* connect(arjun),
  };
});

const roundTwoLayer = MemoryChanges.layer.pipe(Layer.provideMerge(layer));
const hasResult = (result: ReturnType<typeof wireResult>["result"], value: object) => {
  assert.isNotTrue(result.isError);
  assert.deepInclude(result.structuredContent, value);
};
const refusedLike = (result: ReturnType<typeof wireResult>["result"], message: string) => {
  assert.isTrue(result.isError);
  assert.deepInclude(result.structuredContent, { message });
};

const agentWork = Effect.gen(function* () {
  const { orgId, rhea, zoya } = yield* team;
  const sql = yield* SqlClient.SqlClient;
  const records = yield* KinRecords;
  const agentId = KinAgentId.make("finance");
  const agent = { _tag: "agent", agentId } as const;
  const owner = { _tag: "person", personId: rhea.personId } as const;
  const writer = Work.ownerWriter({ ...owner, orgId });
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${agentId}, ${orgId}, 'Finance', 'lead', ${rhea.personId}, 0)`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
    VALUES ('finance-chat', ${orgId}, 'direct', 'owner:finance', 0, 0)`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES ('finance-chat-owner', ${orgId}, 'finance-chat', 'person', ${rhea.personId}, 'owner', 0)`;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${agentId}, ${orgId}, 'Finance', 0, '{}', '[]', 'finance-chat')`;
  const connect = yield* reachEndpoint;
  const connectKey = Effect.fnUntraced(function* (reach: "tasks" | "everything", app = rhea.app) {
    const { secret } = yield* TasksKeys.issue(app, { orgId, reach });
    const request = yield* connect(secret);
    return (name: string, args: object) =>
      request("tools/call", { name, arguments: args }).pipe(Effect.map(toolResult));
  });
  const make = (title: string, fields: Partial<CreateInput> = {}) =>
    records
      .create(orgId, writer, { originKey: title, title, owner, ...fields })
      .pipe(Effect.map(({ row }) => row));
  const wakeReasons = sql<{ reason: string }>`SELECT json_extract(json, '$.reason') AS reason
    FROM kin_events WHERE org_id = ${orgId} AND agent_id = ${agentId} ORDER BY rowid`.pipe(
    Effect.map((events) => events.map(({ reason }) => reason)),
  );
  return {
    orgId,
    sql,
    records,
    agent,
    owner,
    writer,
    make,
    wakeReasons,
    connectKey,
    ownerApp: rhea.app,
    memberApp: zoya.app,
    zoya: { _tag: "person", personId: zoya.personId } as const,
    tasks: yield* connectKey("tasks"),
    wide: yield* connectKey("everything"),
  };
});

const taskPage = Schema.decodeUnknownSync(
  Schema.Struct({
    tasks: Schema.Array(Schema.Struct({ key: KinRecordKey })),
    more: Schema.Boolean,
    next: Schema.NullOr(Schema.String),
  }),
);
const taskKeyOf = Schema.decodeUnknownEffect(Schema.Struct({ key: KinRecordKey }));
const keysOf = (page: { readonly tasks: ReadonlyArray<{ readonly key: KinRecordKey }> }) =>
  page.tasks.map((row) => row.key);

it.effect("open coding agent sessions see tasks given since they connected", () =>
  Effect.gen(function* () {
    const { orgId, records, make, writer, agent, owner, zoya, memberApp, connectKey } =
      yield* agentWork;
    const reader = [{ ...zoya, orgId }];
    const from = [{ ...owner, orgId }];
    const narrow = yield* connectKey("tasks", memberApp);
    const wide = yield* connectKey("everything", memberApp);
    const mine = { orgId, owner: zoya, open: true } as const;
    const page = Effect.fnUntraced(function* (
      read: typeof narrow,
      name: string,
      args: object = {},
    ) {
      const result = yield* read(name, args);
      assert.isNotTrue(result.isError);
      return taskPage(result.structuredContent);
    });

    assert.deepStrictEqual(keysOf(yield* page(wide, "list_my_tasks")), []);
    assert.deepStrictEqual(keysOf(yield* page(narrow, "list_my_tasks")), []);
    const project = yield* make("Invented rehearsal", { list: "projects" });
    const projectRead = { orgId, project: project.key, open: true };
    const unshared = yield* make("Invented rehearsal schedule", { projectId: project.recordId });
    const moved = yield* make("Invented music");
    const helper = yield* make("Invented invitations", {
      fields: { alsoOn: [`person:${zoya.personId}`] },
    });
    const created = yield* Work.create(from, {
      orgId,
      clientRequestId: "invented-check-sound",
      title: "Invented sound check",
      owner: zoya,
    });
    yield* Work.assign(from, { orgId, key: moved.key, to: zoya });
    const { row: agentTask } = yield* records.create(
      orgId,
      { actor: agent, via: "lead" },
      {
        originKey: "invented-check-lights",
        title: "Invented lights",
        owner: zoya,
        state: "waiting",
        waitingOn: owner,
      },
    );
    assert.strictEqual(agentTask.assignedByAgent, agent.agentId);
    const privateTask = yield* make("Invented private rehearsal", {
      owner: zoya,
      sensitive: true,
    });
    const screen = (yield* Work.list(reader, mine)).records.map((row) => row.key);
    const fresh = [moved.key, helper.key, created.key, agentTask.key];
    assert.sameMembers(screen, [...fresh, privateTask.key]);
    for (const read of [narrow, wide]) {
      assert.sameMembers(keysOf(yield* page(read, "list_my_tasks")), [...fresh, privateTask.key]);
      assert.sameMembers(keysOf(yield* page(read, "list_tasks")), [...fresh, privateTask.key]);
      assert.sameMembers(keysOf(yield* page(read, "list_tasks", { holder: "me" })), [
        moved.key,
        created.key,
        agentTask.key,
        privateTask.key,
      ]);
      for (const key of [...fresh, privateTask.key])
        hasResult(yield* read("get_task", { key }), { key });
      assert.deepStrictEqual(keysOf(yield* page(read, "list_tasks", { project: project.key })), []);
      assert.isTrue((yield* read("get_task", { key: unshared.key })).isError);
    }

    yield* records.update(orgId, writer, project.key, {
      fields: { members: [`person:${zoya.personId}`] },
    });
    assert.deepStrictEqual(
      (yield* Work.list(reader, projectRead)).records.map((row) => row.key),
      [unshared.key],
    );
    for (const read of [narrow, wide]) {
      assert.deepStrictEqual(keysOf(yield* page(read, "list_tasks", { project: project.key })), [
        unshared.key,
      ]);
      hasResult(yield* read("get_task", { key: unshared.key }), { key: unshared.key });
    }

    const waiting = yield* wide("list_waiting", {});
    assert.isNotTrue(waiting.isError);
    assert.notInclude(JSON.stringify(waiting.structuredContent), JSON.stringify(created.key));
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["private project", "private client", "helper"])(
  "the coding agent can read a participant task on a %s fixture",
  (kind) =>
    Effect.gen(function* () {
      const { orgId, make, zoya, memberApp, connectKey } = yield* agentWork;
      const client = yield* make("Invented quiet client", { list: "clients", sensitive: true });
      const project = yield* make("Invented quiet project", {
        list: "projects",
        ...(kind === "private client" ? { partyId: client.recordId } : { sensitive: true }),
      });
      const task = yield* make("Invented setup", {
        projectId: project.recordId,
        ...(kind === "helper"
          ? { fields: { alsoOn: [`person:${zoya.personId}`] } }
          : { owner: zoya }),
      });
      const screen = yield* Work.get([{ ...zoya, orgId }], { orgId, key: task.key });
      assert.strictEqual(screen.key, task.key);

      for (const reach of ["everything", "tasks"] as const) {
        const read = yield* connectKey(reach, memberApp);
        const mine = yield* read("list_my_tasks", {});
        const all = yield* read("list_tasks", {});
        const held = yield* read("list_tasks", { holder: "me" });
        assert.deepStrictEqual(
          {
            mine: keysOf(taskPage(mine.structuredContent)),
            all: keysOf(taskPage(all.structuredContent)),
            held: keysOf(taskPage(held.structuredContent)),
          },
          { mine: [task.key], all: [task.key], held: kind === "helper" ? [] : [task.key] },
        );
        hasResult(yield* read("get_task", { key: task.key }), {
          key: task.key,
          project: project.key,
        });
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("task keys follow Work visibility and writes, not the project's directory access", () =>
  Effect.gen(function* () {
    const { orgId, make, writer, owner, ownerApp, agent, zoya, memberApp, connectKey, wide } =
      yield* agentWork;
    const reader = [{ ...zoya, orgId }];
    const lead = [{ ...owner, orgId }];
    const project = yield* make("Invented quiet venue", { list: "projects", sensitive: true });
    const publicProject = yield* make("Invented public venue", { list: "projects" });
    const task = yield* make("Invented private task", {
      owner: zoya,
      projectId: project.recordId,
      notes: "Invented brief",
      steps: [{ title: "Count the seats", done: false }],
    });
    const people = yield* People.KinPeople;
    yield* people.setAccess(ownerApp, { orgId, personId: zoya.personId, access: "co_owner" });
    yield* Work.update(reader, { orgId, key: task.key, sensitive: true });
    yield* people.setAccess(ownerApp, { orgId, personId: zoya.personId, access: "member" });
    const hidden = yield* make("Invented other private task", {
      owner: agent,
      projectId: project.recordId,
      sensitive: true,
    });
    const visible = yield* make("Invented visible team task", {
      projectId: project.recordId,
      team: true,
    });
    const outside = yield* make("Invented work on public project", {
      owner: zoya,
      projectId: publicProject.recordId,
      sensitive: true,
    });
    const { row: doc } = yield* Docs.create(
      orgId,
      writer,
      {},
      {
        title: "Invented confidential doc",
        body: "Invented confidential text.",
        owner,
        summary: "Made",
        originKey: "invented-confidential-doc",
        projectId: project.recordId,
      },
    );
    assert.isTrue(
      (yield* Work.get(reader, { orgId, key: hidden.key }).pipe(Effect.result))._tag === "Failure",
    );
    const screen = yield* Work.list(reader, { orgId, open: true });
    assert.sameMembers(
      screen.records.map((row) => row.key),
      [task.key, visible.key, outside.key],
    );
    for (const reach of ["everything", "tasks"] as const) {
      const read = yield* connectKey(reach, memberApp);
      assert.sameMembers(keysOf(taskPage((yield* read("list_tasks", {})).structuredContent)), [
        task.key,
        visible.key,
        outside.key,
      ]);
      assert.sameMembers(keysOf(taskPage((yield* read("list_my_tasks", {})).structuredContent)), [
        task.key,
        outside.key,
      ]);
      hasResult(yield* read("get_task", { key: task.key }), {
        key: task.key,
        brief: "Invented brief",
        project: project.key,
      });
      for (const key of [hidden.key, "W-999"]) {
        const denied = yield* read("get_task", { key });
        refusedLike(denied, `No entry ${key} in Work.`);
        assert.deepInclude(denied.structuredContent, { reason: "not_found" });
      }
      refusedLike(
        yield* read("set_task_state", { key: hidden.key, state: "doing" }),
        `No entry ${hidden.key} in Work.`,
      );
      hasResult(
        yield* read("comment_on_task", { key: task.key, text: `Invented update, ${reach}` }),
        {
          key: task.key,
          posted: true,
        },
      );
      const done = reach === "tasks";
      const state = done ? "doing" : "open";
      hasResult(yield* read("set_task_state", { key: task.key, state }), { key: task.key, state });
      hasResult(
        yield* read("tick_task_step", { key: task.key, index: 0, title: "Count the seats", done }),
        {
          checklist: [{ title: "Count the seats", done }],
        },
      );
    }
    assert.sameMembers(
      keysOf(taskPage((yield* wide("list_tasks", { project: project.key })).structuredContent)),
      [task.key, hidden.key, visible.key],
    );
    const moved = yield* wide("create_task", {
      title: "Invented new setup",
      project: project.key,
      holder: "Zoya",
    });
    assert.isNotTrue(moved.isError);
    const { key } = yield* taskKeyOf(moved.structuredContent);
    hasResult(moved, { project: project.key });
    hasResult(yield* wide("update_task", { key, project: publicProject.key }), {
      project: publicProject.key,
    });
    assert.strictEqual((yield* Work.get(lead, { orgId, key })).project?.key, publicProject.key);
    hasResult(yield* wide("hand_over_tasks", { from: "Zoya", to: "me" }), {
      keys: [task.key, outside.key, key],
      kept: 0,
    });
    assert.deepStrictEqual((yield* Work.get(lead, { orgId, key: task.key })).owner, owner);
    refusedLike(yield* wide("open_project", { key: project.key }), "Not found.");
    refusedLike(yield* wide("read_doc", { key: doc.key }), "Not found.");
    const opened = yield* wide("open_project", { key: publicProject.key });
    assert.isNotTrue(opened.isError);
    assert.notInclude(JSON.stringify(opened.structuredContent), JSON.stringify(outside.key));
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["obligation", "issue", "dropped task"] as const)(
  "task-key tools leave a visible %s alone",
  (kind) =>
    Effect.gen(function* () {
      const { orgId, make, records, sql, owner, zoya, memberApp, connectKey } = yield* agentWork;
      const reader = [{ ...zoya, orgId }];
      const author = [{ ...owner, orgId }];
      const calls = [
        ["get_task", {}],
        ["set_task_state", { state: "doing" }],
        ["comment_on_task", { text: "Invented progress" }],
        ["tick_task_step", { index: 0, title: "Count chairs", done: true }],
        ["update_task", { title: "Invented new title" }],
        ["hand_task_back", { note: "Invented return" }],
        ["nudge_task", {}],
      ] as const;
      for (const reach of ["tasks", "everything"] as const) {
        const call = yield* connectKey(reach, memberApp);
        for (const [name, args] of calls) {
          const { key, recordId } = yield* make(`Invented ${kind} for ${reach}/${name}`, {
            category: kind === "dropped task" ? "task" : kind,
            owner: zoya,
            steps: [{ title: "Count chairs", done: false }],
          });
          if (kind === "dropped task") yield* Work.update(author, { orgId, key, state: "dropped" });
          else assert.strictEqual((yield* Work.get(reader, { orgId, key })).key, key);

          const comments = sql`SELECT seq, body FROM kin_record_comments
            WHERE org_id = ${orgId} AND record_id = ${recordId} ORDER BY seq`;
          const before = { row: yield* records.get(orgId, key), comments: yield* comments };
          const result = yield* call(name, { key, ...args });
          const label = `${reach}/${name} on ${kind}`;
          expect
            .soft({ isError: result.isError, detail: result.structuredContent }, label)
            .toMatchObject({ isError: true, detail: { reason: "not_found" } });
          expect
            .soft({ row: yield* records.get(orgId, key), comments: yield* comments }, label)
            .toEqual(before);
        }
      }
    }).pipe(Effect.provide(layer)),
);

const referenceDenial = Schema.decodeUnknownEffect(
  Schema.Struct({ reason: Schema.String, message: Schema.String }),
);

it.effect.each(["unrelated project", "project they lead", "client"] as const)(
  "task-key filing treats a hidden %s like a missing reference",
  (kind) =>
    Effect.gen(function* () {
      const { orgId, make, records, sql, zoya, memberApp, connectKey } = yield* agentWork;
      const reader = [{ ...zoya, orgId }];
      const client = kind === "client";
      const target = yield* make(`Invented private ${kind}`, {
        list: client ? "clients" : "projects",
        sensitive: true,
        ...(kind === "project they lead" ? { owner: zoya } : {}),
      });
      const ref = { orgId, key: target.key };
      const denied = client
        ? yield* Clients.party(reader, ref).pipe(Effect.flip)
        : yield* Clients.project(reader, ref).pipe(Effect.flip);
      assert.strictEqual(denied.reason, "not_found");

      const count = sql<{ total: number }>`SELECT count(*) AS total FROM kin_records
        WHERE org_id = ${orgId} AND register_id = 'work'`;
      const field = client ? "client" : "project";
      const unknown = client ? "C-999" : "P-999";
      const visibleProject = yield* make("Invented project to move from", {
        list: "projects",
        owner: zoya,
      });
      for (const reach of ["tasks", "everything"] as const) {
        const call = yield* connectKey(reach, memberApp);
        const original = yield* make(`Invented ${reach} task to move`, {
          owner: zoya,
          projectId: visibleProject.recordId,
        });
        assert.strictEqual(
          (yield* Work.get(reader, { orgId, key: original.key })).key,
          original.key,
        );
        for (const [name, args] of [
          ["create_task", { title: `Invented ${reach} task to file` }],
          ["update_task", { key: original.key }],
        ] as const) {
          const before = yield* records.get(orgId, original.key);
          const total = yield* count;
          const absent = yield* call(name, { ...args, [field]: unknown });
          refusedLike(absent, `No ${field} ${unknown} in Work.`);
          const missing = yield* referenceDenial(absent.structuredContent);
          assert.strictEqual(missing.reason, "not_found");

          const hidden = yield* call(name, { ...args, [field]: target.key });
          expect
            .soft(
              { isError: hidden.isError, detail: hidden.structuredContent },
              `${reach}/${name} under hidden ${kind}`,
            )
            .toMatchObject({
              isError: true,
              detail: { ...missing, message: missing.message.replace(unknown, target.key) },
            });
          expect.soft(yield* count, `${reach}/${name} task count`).toEqual(total);
          expect
            .soft(yield* records.get(orgId, original.key), `${reach}/${name} original task`)
            .toEqual(before);
        }
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("a member's task key can file on a project they can open under a private client", () =>
  Effect.gen(function* () {
    const { orgId, make, records, zoya, memberApp, connectKey } = yield* agentWork;
    const reader = [{ ...zoya, orgId }];
    const client = yield* make("Invented private client", { list: "clients", sensitive: true });
    const project = yield* make("Invented private client project", {
      list: "projects",
      owner: zoya,
      partyId: client.recordId,
    });
    assert.strictEqual(
      (yield* Clients.project(reader, { orgId, key: project.key })).project.key,
      project.key,
    );
    for (const reach of ["tasks", "everything"] as const) {
      const call = yield* connectKey(reach, memberApp);
      const filed = yield* call("create_task", {
        title: `Invented ${reach} task on a private client's project`,
        project: project.key,
      });
      hasResult(filed, { project: project.key });
      const { key } = yield* taskKeyOf(filed.structuredContent);
      assert.strictEqual((yield* records.get(orgId, key))?.projectId, project.recordId);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("both task lists continue past a full first page to a new assignment", () =>
  Effect.gen(function* () {
    const { orgId, make, owner, zoya, memberApp, connectKey } = yield* agentWork;
    const reader = [{ ...zoya, orgId }];
    const from = [{ ...owner, orgId }];
    const read = yield* connectKey("everything", memberApp);
    for (let i = 0; i < 100; i++) {
      yield* make(`Invented scheduled job ${i}`, {
        owner: zoya,
        dueAt: Date.parse("2026-12-01T10:00:00Z"),
      });
    }
    const first = taskPage((yield* read("list_my_tasks", {})).structuredContent);
    assert.lengthOf(first.tasks, 100);
    assert.isFalse(first.more);
    const fresh = yield* Work.create(from, {
      orgId,
      clientRequestId: "invented-fill-vase",
      title: "Invented fill vase",
      owner: zoya,
    });
    const screen = yield* Work.list(reader, { orgId, open: true, byMove: true });
    assert.include(
      screen.records.map((row) => row.key),
      fresh.key,
    );
    hasResult(yield* read("get_task", { key: fresh.key }), { key: fresh.key });
    for (const [tool, args] of [
      ["list_tasks", { holder: "me" }],
      ["list_my_tasks", {}],
    ] as const) {
      const after = taskPage((yield* read(tool, args)).structuredContent);
      assert.deepStrictEqual(keysOf(after), keysOf(first));
      assert.isTrue(after.more);
      assert.isString(after.next);
      const next = taskPage((yield* read(tool, { ...args, cursor: after.next })).structuredContent);
      assert.deepStrictEqual(keysOf(next), [fresh.key]);
      assert.isNull(next.next);
      assert.isFalse(next.more);
    }
  }).pipe(Effect.provide(layer)),
);

const agentTaskRefusal =
  "A tasks key can't give work to an agent. Use a key for everything, or do this in Avalon Flow.";

it.effect.each([
  ["create holder", "create_task", "holder", "assigned"],
  ["create alsoOn", "create_task", "alsoOn", "joined"],
  ["update holder", "update_task", "holder", "assigned"],
  ["update alsoOn", "update_task", "alsoOn", "joined"],
  ["handover target", "hand_over_tasks", "to", "assigned"],
] as const)("agent task names: %s is refused for tasks keys only", ([, tool, field, wake]) =>
  Effect.gen(function* () {
    const { orgId, sql, tasks, wide, make, zoya, wakeReasons } = yield* agentWork;
    const { key } = yield* make("Invented filing", { owner: zoya });
    const base =
      tool === "create_task"
        ? { title: "Invented filing" }
        : tool === "update_task"
          ? { key }
          : { from: "Zoya" };
    const args = (name: string) => ({ ...base, [field]: field === "alsoOn" ? [name] : name });
    const count = sql<{ n: number }>`SELECT count(*) AS n FROM kin_records WHERE org_id = ${orgId}`;
    const before = yield* count;
    refusedLike(yield* tasks(tool, args("Finance")), agentTaskRefusal);
    assert.deepStrictEqual(yield* count, before);
    assert.deepStrictEqual(yield* wakeReasons, []);
    assert.isNotTrue((yield* wide(tool, args("Finance"))).isError);
    assert.deepStrictEqual(yield* wakeReasons, [wake]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a tasks key never slides an agent's name onto a person with a close one", () =>
  Effect.gen(function* () {
    const { orgId, sql, tasks, wide, make, zoya, wakeReasons } = yield* agentWork;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('financier', ${orgId}, 'financier', 'Financier', 0, NULL)`;
    yield* make("Invented ledger", {
      owner: { _tag: "person", personId: KinPersonId.make("financier") },
    });
    const { key } = yield* make("Invented filing", { owner: zoya });
    const before = yield* sql<{
      n: number;
    }>`SELECT count(*) AS n FROM kin_records WHERE org_id = ${orgId}`;
    refusedLike(
      yield* tasks("create_task", { title: "Invented memo", holder: "Finance" }),
      agentTaskRefusal,
    );
    refusedLike(yield* tasks("update_task", { key, alsoOn: ["Finance"] }), agentTaskRefusal);
    refusedLike(yield* tasks("hand_over_tasks", { from: "Finance", to: "Zoya" }), agentTaskRefusal);
    assert.deepStrictEqual(
      yield* sql<{ n: number }>`SELECT count(*) AS n FROM kin_records WHERE org_id = ${orgId}`,
      before,
    );
    const created = yield* tasks("create_task", { title: "Invented note", holder: "Financier" });
    hasResult(created, { holder: "Financier" });
    const { key: madeKey } = decodeSavedKey(created.structuredContent);
    hasResult(yield* tasks("update_task", { key: madeKey, holder: "Zoya", brief: "Filed" }), {
      holder: "Zoya",
      brief: "Filed",
    });
    assert.deepStrictEqual(yield* wakeReasons, []);
    assert.isNotTrue(
      (yield* wide("create_task", { title: "Invented memo", holder: "Finance" })).isError,
    );
    assert.deepStrictEqual(yield* wakeReasons, ["assigned"]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["comment", "comment_on_task", { text: "Invented instructions" }, "commented"],
  ["complete", "set_task_state", { state: "done" }, "withdrawn"],
  ["reopen", "set_task_state", { state: "open" }, "assigned"],
  [
    "edit brief and title",
    "update_task",
    { title: "Invented title", brief: "Invented instructions" },
    null,
  ],
  ["replace holder", "update_task", { holder: "Zoya" }, "withdrawn"],
  ["edit helper brief", "update_task", { brief: "Invented instructions" }, null],
  ["comment with helper", "comment_on_task", { text: "Invented instructions" }, null],
  ["comment while waiting on agent", "comment_on_task", { text: "Invented update" }, null],
  ["bulk move with helper", "hand_over_tasks", { from: "me", to: "Zoya" }, null],
  ["remove helper", "update_task", { alsoOn: ["Zoya"] }, "withdrawn"],
  ["return to giver", "hand_task_back", { note: "Invented instructions" }, "handed_back"],
  ["bulk move from holder", "hand_over_tasks", { from: "Finance", to: "Zoya" }, "withdrawn"],
] as const)("agent task changes: %s is refused for tasks keys only", ([label, tool, input, wake]) =>
  Effect.gen(function* () {
    const { orgId, sql, records, tasks, wide, make, agent, owner, wakeReasons } = yield* agentWork;
    const hasHelper = label.includes("helper");
    const waiting = label === "comment while waiting on agent";
    const other = label === "bulk move with helper" ? yield* make("Invented packing") : null;
    const { key, recordId } = yield* make("Invented filing", {
      owner: label === "return to giver" || hasHelper || waiting ? owner : agent,
      ...(waiting ? { state: "waiting" as const, waitingOn: agent } : {}),
      ...(hasHelper ? { fields: { alsoOn: [`agent:${agent.agentId}`] } } : {}),
      ...(label === "reopen" ? { state: "done" as const } : {}),
    });
    if (label === "return to giver")
      yield* sql`UPDATE kin_records SET assigned_by_person_id = NULL, assigned_by_agent_id = ${agent.agentId}
          WHERE org_id = ${orgId} AND record_id = ${recordId}`;
    const before = yield* wakeReasons;
    const taskBefore = yield* records.get(orgId, key);
    const args = tool === "hand_over_tasks" ? input : { key, ...input };
    const read = yield* tasks("get_task", { key });
    hasResult(read, { key });
    refusedLike(yield* tasks(tool, args), agentTaskRefusal);
    assert.deepStrictEqual(yield* wakeReasons, before);
    assert.deepStrictEqual(yield* records.get(orgId, key), taskBefore);
    if (other !== null) assert.deepStrictEqual(yield* records.get(orgId, other.key), other);
    assert.deepStrictEqual(yield* tasks("get_task", { key }), read);
    assert.isNotTrue((yield* wide(tool, args)).isError);
    assert.deepStrictEqual(yield* wakeReasons, wake === null ? before : [...before, wake]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a tasks key cannot nudge or tick an agent task", () =>
  Effect.gen(function* () {
    const { tasks, wide, make, agent, wakeReasons } = yield* agentWork;
    const { key } = yield* make("Invented filing", {
      owner: agent,
      steps: [{ title: "Count folders", done: false }],
    });
    const before = yield* wakeReasons;
    refusedLike(yield* tasks("nudge_task", { key }), agentTaskRefusal);
    refusedLike(
      yield* wide("nudge_task", { key }),
      "Only a person holding a task can be asked where it stands.",
    );
    const tick = { key, index: 0, title: "Count folders", done: true };
    refusedLike(yield* tasks("tick_task_step", tick), agentTaskRefusal);
    hasResult(yield* tasks("get_task", { key }), {
      checklist: [{ title: "Count folders", done: false }],
    });
    hasResult(yield* wide("tick_task_step", tick), {
      checklist: [{ title: "Count folders", done: true }],
    });
    assert.deepStrictEqual(yield* wakeReasons, before);
  }).pipe(Effect.provide(layer)),
);

it.effect("only the everything key can change state when an agent gave the task", () =>
  Effect.gen(function* () {
    const { orgId, sql, tasks, wide, make, agent, wakeReasons } = yield* agentWork;
    const { key, recordId } = yield* make("Invented filing");
    yield* sql`UPDATE kin_records SET assigned_by_person_id = NULL, assigned_by_agent_id = ${agent.agentId}
      WHERE org_id = ${orgId} AND record_id = ${recordId}`;
    for (const state of ["done", "open"]) {
      refusedLike(yield* tasks("set_task_state", { key, state }), agentTaskRefusal);
      hasResult(yield* wide("set_task_state", { key, state }), { state });
    }
    assert.deepStrictEqual(yield* wakeReasons, []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "Dev ticks a project task, Zoya hands one back, and Rhea nudges and hands over through Work",
  () =>
    Effect.gen(function* () {
      const { orgId, sql, records, person, make, authored, rhea, meera, dev, zoya, arjun } =
        yield* roundTwo;
      const project = yield* make("Invented fair", {
        list: "projects",
        owner: person(dev.app[0]!.personId),
        fields: { members: [`person:${zoya.app[0]!.personId}`] },
      });
      const task = (title: string, fields: Partial<CreateInput> = {}) =>
        make(title, {
          projectId: project.recordId,
          owner: person(zoya.app[0]!.personId),
          team: true,
          steps: [{ title: "Book the room", done: false }],
          ...fields,
        });
      const held = yield* task("Invented hallway");
      const appHeld = yield* task("Invented app hallway");
      const closedTask = yield* task("Invented closed job", { state: "done" });
      const tick = { key: held.key, index: 0, title: "Book the room", done: true };
      const denied = yield* Work.tickStep(arjun.app, { orgId, ...tick }).pipe(Effect.flip);
      refusedLike(yield* arjun.use("tick_task_step", tick), denied.message);
      const appTicked = yield* Work.tickStep(dev.app, { orgId, ...tick, key: appHeld.key });
      hasResult(yield* dev.use("tick_task_step", tick), { checklist: appTicked.checklist });
      hasResult(yield* dev.use("tick_task_step", tick), { checklist: appTicked.checklist });
      yield* authored(held, dev.sessionId);

      const returning = yield* task("Invented samples");
      const appReturning = yield* task("Invented app samples");
      const back = { key: returning.key, note: "I need the samples first." };
      const returnDenied = yield* Work.handBack(rhea.app, { orgId, ...back }).pipe(Effect.flip);
      refusedLike(yield* rhea.use("hand_task_back", back), returnDenied.message);
      const appReturn = yield* Work.handBack(zoya.app, { orgId, ...back, key: appReturning.key });
      hasResult(yield* zoya.use("hand_task_back", back), { to: appReturn.to });
      yield* zoya.use("hand_task_back", back);
      yield* authored(returning, zoya.sessionId);
      const givenBack = yield* Work.list(rhea.app, { orgId, byMove: true });
      assert.deepInclude(
        givenBack.moves?.find((row) => row.key === returning.key),
        {
          handedBackByCodingAgent: true,
        },
      );

      for (const [name, args] of [
        ["tick_task_step", tick],
        ["hand_task_back", back],
        ["nudge_task", { key: held.key }],
      ] as const) {
        const response = yield* rhea.use(name, { ...args, key: project.key });
        assert.isTrue(response.isError);
        assert.deepInclude(response.structuredContent, { reason: "not_found" });
      }
      const nudgeDenied = yield* Work.nudge(zoya.app, { orgId, key: held.key }).pipe(Effect.flip);
      refusedLike(yield* zoya.use("nudge_task", { key: held.key }), nudgeDenied.message);
      const appNudged = yield* Work.nudge(rhea.app, { orgId, key: appHeld.key });
      hasResult(yield* rhea.use("nudge_task", { key: held.key }), { already: appNudged.already });
      hasResult(yield* rhea.use("nudge_task", { key: held.key }), { already: true });
      const news = yield* sql<{ name: string; coded: number | null }>`SELECT
      json_extract(body, '$.name') AS name, json_extract(body, '$.codingAgent') AS coded
      FROM kin_held_posts WHERE org_id = ${orgId} AND json_extract(body, '$.key') = ${held.key}
        AND json_extract(body, '$.kind') = 'nudged'`;
      assert.deepStrictEqual(news, [{ name: "Rhea", coded: 1 }]);
      const asked = yield* Work.list(zoya.app, { orgId, byMove: true });
      assert.deepInclude(
        asked.moves?.find((row) => row.key === held.key),
        {
          askedByCodingAgent: true,
        },
      );

      const from = person(zoya.app[0]!.personId);
      const to = person(arjun.app[0]!.personId);
      const move = { from: "Zoya Sheikh", to: "Arjun" };
      const deniedMove = yield* Work.handOver(arjun.app, { orgId, from, to }).pipe(Effect.flip);
      refusedLike(yield* arjun.use("hand_over_tasks", move), deniedMove.message);
      const byHand = yield* Work.handOver(meera.app, { orgId, from, to, dryRun: true });
      const moved = byHand.keys;
      hasResult(yield* meera.use("hand_over_tasks", move), { keys: moved, kept: 0 });
      hasResult(yield* meera.use("hand_over_tasks", move), { keys: [], kept: 0 });
      assert.strictEqual((yield* records.get(orgId, held.key))?.ownerId, to.personId);
      assert.strictEqual((yield* records.get(orgId, closedTask.key))?.ownerId, from.personId);
      yield* authored(appHeld, meera.sessionId);

      hasResult(yield* arjun.use("hand_over_tasks", { from: "me", to: "Zoya Sheikh" }), {
        keys: moved,
        kept: 0,
      });
      for (const key of moved) {
        assert.strictEqual((yield* records.get(orgId, key))?.ownerId, from.personId);
      }
      const heldForZoya = yield* sql<{ id: string }>`SELECT hold_id AS id FROM kin_held_posts
        WHERE org_id = ${orgId} AND person_id = ${from.personId}
          AND json_extract(body, '$.by') = ${to.personId}`;
      const banner = yield* taskNewsBanner(
        orgId,
        heldForZoya.map(({ id }) => id),
      );
      assert.strictEqual(banner?.body, `Arjun (coding agent) gave you ${moved.length} tasks`);
    }).pipe(Effect.scoped, Effect.provide(roundTwoLayer)),
);

it.effect(
  "Rhea and Meera add links, pin notes, restore docs, and save goals through their app services",
  () =>
    Effect.gen(function* () {
      const { orgId, sql, records, writer, make, authored, rhea, meera, arjun } = yield* roundTwo;
      const task = yield* make("Invented phone stand", { team: true });
      const privateTask = yield* make("Invented quiet task", { sensitive: true });
      const url = "https://example.test/stand";
      const link = { key: task.key, url };
      const linkDenied = yield* Work.addLink(arjun.app, { orgId, ...link }).pipe(Effect.flip);
      refusedLike(yield* arjun.use("add_link", link), linkDenied.message);
      const invalid = { ...link, url: "file:///invented" };
      const badLink = yield* Work.addLink(rhea.app, { orgId, ...invalid }).pipe(Effect.flip);
      refusedLike(yield* rhea.use("add_link", invalid), badLink.message);
      const twin = yield* make("Invented app phone stand");
      yield* Work.addLink(rhea.app, { orgId, key: twin.key, url });
      hasResult(yield* rhea.use("add_link", link), { key: task.key });
      hasResult(yield* rhea.use("add_link", link), { key: task.key });
      const links = (recordId: string) => sql<{
        target: string;
      }>`SELECT target FROM kin_record_links
      WHERE org_id = ${orgId} AND record_id = ${recordId}`;
      assert.deepStrictEqual(yield* links(task.recordId), yield* links(twin.recordId));
      yield* authored(task, rhea.sessionId, "linked");
      assert.deepInclude(
        (yield* rhea.use("add_link", { ...link, key: privateTask.key })).structuredContent,
        {
          reason: "not_found",
        },
      );

      yield* presetList(orgId, "invoices", 0);
      const invoice = yield* make("Invented invoice draft", { list: "invoices" });
      yield* Work.addLink(rhea.app, { orgId, key: invoice.key, url });
      const moneyLink = { key: invoice.key, url: "https://example.test/draft" };
      refusedLike(
        yield* rhea.use("add_link", moneyLink),
        "A coding agent's key never deletes or archives anything, nor records or changes money: the person does that in Avalon Flow.",
      );
      assert.deepStrictEqual(yield* links(invoice.recordId), [{ target: url }]);

      const project = yield* make("Invented shared project", { list: "projects" });
      const hidden = yield* make("Invented private project", { list: "projects", sensitive: true });
      const note = { key: project.key, body: "A" };
      const noteRequest = {
        orgId,
        ...note,
        body: "Check the glazing first.",
        clientRequestId: "app-note",
      };
      const noNote = yield* projectNote(arjun.app, noteRequest).pipe(Effect.flip);
      refusedLike(yield* arjun.use("set_project_note", note), noNote.message);
      yield* projectNote(meera.app, noteRequest);
      const notes = sql<{ id: string }>`SELECT coding_agent_key AS id FROM kin_record_comments
        WHERE org_id = ${orgId} AND record_id = ${project.recordId} AND coding_agent_key IS NOT NULL
        ORDER BY seq`;
      const setNote = (body: string) => meera.use("set_project_note", { key: project.key, body });
      for (const body of ["A", "B", "A", "A"]) hasResult(yield* setNote(body), { note: body });
      assert.deepStrictEqual(
        yield* notes,
        Array.from({ length: 3 }, () => ({ id: meera.sessionId })),
      );
      for (const body of ["", "X", "", ""]) hasResult(yield* setNote(body), { note: body || null });
      assert.lengthOf(yield* notes, 6);
      const activity = yield* commentsPage(meera.app, { orgId, key: project.key, beforeSeq: 100 });
      assert.deepStrictEqual(
        activity.comments.map((comment) => comment.seq),
        [1, 2, 3, 4, 6],
      );
      hasResult(yield* setNote("X"), { note: "X" });
      assert.deepInclude(
        (yield* rhea.use("set_project_note", { ...note, key: hidden.key })).structuredContent,
        {
          reason: "not_found",
        },
      );

      const document = Effect.fn("test.roundTwoDocument")(function* (
        title: string,
        projectId?: string,
      ) {
        const { row } = yield* Docs.create(
          orgId,
          writer,
          {},
          {
            title,
            body: "Version one.\n",
            owner: writer.actor,
            summary: "Made",
            originKey: title,
            ...(projectId === undefined ? {} : { projectId }),
          },
        );
        const key = KinRecordKey.make(row.key);
        yield* Docs.rewrite(
          orgId,
          writer,
          {},
          { key },
          {
            body: "Version two.\n",
            baseVersion: 1,
            summary: "Edited",
            originKey: `${title}-2`,
          },
        );
        return { ...row, key };
      });
      const doc = yield* document("Invented draft");
      const appDoc = yield* document("Invented app draft");
      const privateDoc = yield* document("Invented hidden draft", hidden.recordId);
      const restore = { key: doc.key, version: 1, latest: 2 };
      const noRestore = yield* OwnerDocs.restore(arjun.app, { orgId, ...restore }).pipe(
        Effect.flip,
      );
      refusedLike(yield* arjun.use("restore_doc_version", restore), noRestore.message);
      const restored = yield* OwnerDocs.restore(meera.app, { orgId, ...restore, key: appDoc.key });
      for (let i = 0; i < 2; i++)
        hasResult(yield* meera.use("restore_doc_version", restore), {
          version: restored.version.version,
        });
      assert.strictEqual(
        (yield* OwnerDocs.get(meera.app, { orgId, key: doc.key })).body,
        restored.body,
      );
      yield* authored(doc, meera.sessionId);
      assert.deepInclude(
        (yield* rhea.use("restore_doc_version", { ...restore, key: privateDoc.key }))
          .structuredContent,
        {
          reason: "not_found",
        },
      );

      const goal = {
        title: "Ship prototypes",
        measure: "manual" as const,
        target: "10",
        current: 2,
        startsOn: "2026-11-01",
        dueOn: "2026-12-01",
      };
      const appGoal = { orgId, ...goal, title: "App prototypes", clientRequestId: "app-goal" };
      const goalDenied = yield* Goals.save(arjun.app, appGoal).pipe(Effect.flip);
      refusedLike(yield* arjun.use("save_goal", goal), goalDenied.message);
      const byHand = yield* Goals.save(meera.app, appGoal);
      const saved = yield* meera.use("save_goal", goal);
      assert.isNotTrue(saved.isError, JSON.stringify(saved.structuredContent));
      assert.deepStrictEqual(yield* meera.use("save_goal", goal), saved);
      const decoded = decodeSavedKey(saved.structuredContent);
      const made = (yield* records.get(orgId, decoded.key))!;
      const other = (yield* records.get(orgId, byHand.key))!;
      assert.strictEqual(made.fieldsJson, other.fieldsJson);
      assert.strictEqual(made.dueAt, other.dueAt);
      yield* authored(made, meera.sessionId, "created");
      const privateGoal = yield* make("Invented private goal", { list: "goals", sensitive: true });
      assert.deepInclude(
        (yield* rhea.use("save_goal", { ...goal, key: privateGoal.key })).structuredContent,
        {
          reason: "not_found",
        },
      );
    }).pipe(Effect.scoped, Effect.provide(roundTwoLayer)),
);

it.effect(
  "Rhea restarts a reachable watch while Arjun is refused and the retry leaves its next look alone",
  () =>
    Effect.gen(function* () {
      const { orgId, sql, make, rhea, arjun } = yield* roundTwo;
      const task = yield* make("Invented kiln check");
      const hidden = yield* make("Invented private kiln check", { sensitive: true });
      const seedWatch = (id: string, recordId: string) =>
        sql`INSERT INTO kin_watches (org_id, watch_id, kind, source, source_key, record_id, about,
        closes_when, audience, why, set_by_kind, next_look_at, interval_ms, state, created_at, updated_at)
        VALUES (${orgId}, ${id}, 'task_out', 'task', ${id}, ${recordId}, 'Invented watch',
          'Task done', 'owner', 'Invented reason', 'code', 100, 100, 'stopped', 0, 0)`;
      yield* seedWatch("app-watch", task.recordId);
      yield* seedWatch("key-watch", task.recordId);
      yield* seedWatch("quiet-watch", hidden.recordId);
      const reader = yield* watchReader(rhea.app, orgId);
      const member = yield* watchReader(arjun.app, orgId);
      const denied = yield* Watches.again(orgId, member, "key-watch").pipe(Effect.flip);
      refusedLike(yield* arjun.use("restart_watch", { watchId: "key-watch" }), denied.message);
      const quiet = yield* rhea.use("restart_watch", { watchId: "quiet-watch" });
      refusedLike(quiet, "Avalon Flow isn't watching that.");
      assert.deepInclude(quiet.structuredContent, { reason: "not_found" });
      const [privateWatch] = yield* sql`SELECT state FROM kin_watches
        WHERE org_id = ${orgId} AND watch_id = 'quiet-watch'`;
      assert.deepStrictEqual(privateWatch, { state: "stopped" });
      yield* TestClock.setTime(1_000);
      const byHand = yield* Watches.again(orgId, reader, "app-watch");
      const input = { watchId: "key-watch" };
      hasResult(yield* rhea.use("restart_watch", input), { state: byHand.watch.state });
      yield* TestClock.setTime(2_000);
      hasResult(yield* rhea.use("restart_watch", input), { state: byHand.watch.state });
      const rows = yield* sql`SELECT state, asked_look_at, next_look_at, interval_ms, updated_at
      FROM kin_watches WHERE org_id = ${orgId} AND watch_id IN ('app-watch', 'key-watch')
      ORDER BY watch_id`;
      assert.lengthOf(rows, 2);
      assert.deepStrictEqual(rows[1], rows[0]);
      assert.deepInclude(rows[1], { updated_at: 1_000 });
      const history = yield* sql`SELECT json_extract(entry_json, '$.result') AS result
      FROM kin_audit WHERE org_id = ${orgId} AND event = 'watch_restarted'`;
      assert.deepStrictEqual(history, [{ result: "Rhea (coding agent) restarted key-watch." }]);
    }).pipe(Effect.scoped, Effect.provide(roundTwoLayer)),
);

it.effect(
  "Meera reads budgets with every private expense and private project left out, and Zoya cannot read the owner budget",
  () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-11-15T12:00:00Z");
      yield* TestClock.setTime(now);
      const { orgId, sql, writer, make, records, meera, zoya } = yield* roundTwo;
      const visible = yield* make("Invented public project", { list: "projects" });
      const hidden = yield* make("Invented quiet project", { list: "projects", sensitive: true });
      const artist = { kind: "person" as const, id: meera.app[0]!.personId };
      yield* presetList(orgId, "expenses", now);
      for (const projectId of [null, visible.recordId, hidden.recordId]) {
        yield* setBudget(
          orgId,
          {
            category: projectId === null ? "office" : null,
            projectId,
            currency: "INR",
            limitMinor: 9_000,
            sourceEventId: `app-budget:${projectId}`,
          },
          artist,
          now,
        );
      }
      yield* make("Invented tiles paid", {
        list: "expenses",
        state: "done",
        dateAt: now,
        category: "office",
        projectId: visible.recordId,
        amount: { minor: 2_000, currency: "INR" },
      });
      yield* make("Invented Berlin desks paid", {
        list: "expenses",
        state: "done",
        dateAt: now,
        category: "office",
        projectId: visible.recordId,
        amount: { minor: 1_000, currency: "EUR" },
      });
      const before = yield* MoneyAnswers.budgets(meera.app, { orgId });
      const expected = {
        ...before,
        budgets: before.budgets.filter((one) => one.project?.key !== hidden.key),
        privateLeftOut: true,
      };
      const privateSpend = yield* make("Invented confidential supplies", {
        list: "expenses",
        state: "done",
        dateAt: now,
        category: "office",
        projectId: visible.recordId,
        amount: { minor: 9_123_456, currency: "INR" },
      });
      yield* records.update(orgId, writer, privateSpend.key, { sensitive: true });
      yield* make("Invented supplies on a quiet project", {
        list: "expenses",
        state: "done",
        dateAt: now,
        category: "office",
        projectId: hidden.recordId,
        amount: { minor: 7_123_456, currency: "USD" },
      });
      // A private EUR invoice settled in INR gives the screens an "about" at its rate.
      yield* presetList(orgId, "invoices", now);
      const privateInvoice = yield* make("Invented confidential invoice", {
        list: "invoices",
        sensitive: true,
        amount: { minor: 50_000, currency: "EUR" },
      });
      yield* sql`INSERT INTO kin_record_payments (org_id, payment_id, record_id, amount_minor,
          currency, paid_on, origin_key, created_at, created_by_kind, received_minor,
          received_currency, rate)
        VALUES (${orgId}, 'private-settled', ${privateInvoice.recordId}, 50_000, 'EUR',
          '2026-11-10', 'private-settled', 0, 'person', 4_500_000, 'INR', '90.000000')`;
      // Every kind of private source changes the app figures.
      const screen = yield* MoneyAnswers.budgets(meera.app, { orgId });
      assert.notDeepEqual(screen.budgets, before.budgets);
      assert.include(JSON.stringify(screen), "9125456");
      assert.include(JSON.stringify(screen), "2026-11-10");
      const denied = yield* MoneyAnswers.budgets(zoya.app, { orgId }).pipe(Effect.flip);
      refusedLike(yield* zoya.use("budgets"), denied.message);
      const beforeRead = yield* sql`SELECT total_changes() AS changes`;
      for (let read = 0; read < 2; read++) {
        const result = yield* meera.use("budgets");
        assert.isNotTrue(result.isError);
        assert.deepStrictEqual(result.structuredContent, expected);
      }
      assert.deepStrictEqual(yield* sql`SELECT total_changes() AS changes`, beforeRead);
    }).pipe(Effect.scoped, Effect.provide(roundTwoLayer)),
);

it.effect(
  "Rhea undoes one team memory change through the same card service without exposing other lines to her key",
  () =>
    Effect.gen(function* () {
      const { orgId, sql, repo, memory, rhea, meera, arjun } = yield* roundTwo;
      const actor = rhea.app[0]!;
      const agentId = KinAgentId.make("invented-lead");
      const chatId = KinChatId.make("invented-direct");
      yield* repo.insertAgent({
        orgId,
        agentId,
        displayName: "Invented Lead",
        role: "lead",
        ownerPersonId: actor.personId,
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, direct_key, last_seq, created_at)
      VALUES (${orgId}, ${chatId}, 'direct', 'invented-direct', 1, '1970-01-01')`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json,
      worker_projects_json, owner_chat_id)
      VALUES (${agentId}, ${orgId}, 'Invented Lead', 'L0', 0, '{}', '[]', ${chatId})`;
      const item = (id: string, sensitive: boolean) => ({
        head: decodeMemoryHead({
          id,
          orgId,
          path: `claims/${id}.md`,
          kind: "claim",
          title: `Invented ${id}`,
          status: "open",
          due: null,
          recorded_at: "1970-01-01T00:00:00.000Z",
          valid_from: "1970-01-01T00:00:00.000Z",
          invalid_at: null,
          superseded_by: null,
          review_by: null,
          source: "fixture",
          said_by: "fixture",
          trust: "owner",
          links: [],
          sensitive,
        }),
        body: "Invented kiln capacity.\n",
      });
      const teamItem = item("shared-kiln", false);
      const appItem = item("app-kiln", false);
      const privateItem = item("private-terms", true);
      const shadowItem = item("private-shadow", false);
      const items = [teamItem, appItem, privateItem, shadowItem];
      for (const one of [teamItem, appItem, shadowItem])
        yield* authorise(orgId, one.head.id, fingerprint(one), "owner_setting");
      const writerCalls: Array<{ itemId: string; codingFor: string | null }> = [];
      yield* memory.attachWriter({
        undo: Effect.fn("test.memoryUndo")(function* (_org, input) {
          const current = items.find(({ head }) => head.id === input.itemId)!;
          const locked =
            current === shadowItem
              ? { ...current, head: { ...current.head, sensitive: true } }
              : current;
          if (input.codingAgent !== undefined) yield* input.codingAgent.admit(locked);
          yield* retireLabels(orgId, [input.itemId]).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.orDie,
          );
          writerCalls.push({
            itemId: input.itemId,
            codingFor: input.codingAgent?.personId ?? null,
          });
          return { _tag: "undone" as const, commit: "c".repeat(40) };
        }),
        relabel: () => Effect.die("Unused"),
        retire: () => Effect.die("Unused"),
        restore: () => Effect.die("Unused"),
        recordDecision: () => Effect.die("Unused"),
        items: () => Effect.succeed(items),
        snapshot: () => Effect.succeed(items),
      });
      const widgetId = KinWidgetId.make("memory-changes:invented-lead:wake");
      const messageId = KinMessageId.make("invented-memory-card");
      yield* sql`INSERT INTO kin_messages (org_id, message_id, chat_id, seq, kind, author_kind,
        author_role, body, mentions_json, status, created_at)
      VALUES (${orgId}, ${messageId}, ${chatId}, 1, 'system', 'system', 'owner',
        'Invented card', '[]', 'posted', '1970-01-01')`;
      yield* repo.insertWidget({
        audience: "chat",
        orgId,
        chatId,
        widgetId,
        messageId,
        widgetClass: "native",
        type: KIN_MEMORY_CHANGES_CARD,
        state: encodeMemoryCard({
          agentId,
          wakeupId: "invented-wake",
          branch: "main",
          base: "a".repeat(40),
          commit: "b".repeat(40),
          more: 0,
          items: items.map(({ head }) => ({
            itemId: head.id,
            path: head.path,
            title: head.title,
            change: "updated",
            undo: null,
          })),
        }),
        source: null,
        feed: null,
        awaiting: [],
        pinnedAt: null,
        closedAt: null,
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
      const input = { widgetId, itemId: teamItem.head.id };
      for (const caller of [arjun, meera]) {
        const no = yield* memory.undo(caller.app, { orgId, ...input }).pipe(Effect.flip);
        refusedLike(yield* caller.use("undo_memory_change", input), no.message);
      }
      const hidden = yield* rhea.use("undo_memory_change", {
        ...input,
        itemId: privateItem.head.id,
      });
      refusedLike(hidden, "Avalon Flow record not found.");
      const shadow = yield* rhea.use("undo_memory_change", {
        ...input,
        itemId: shadowItem.head.id,
      });
      refusedLike(shadow, "Avalon Flow record not found.");
      const found = yield* rhea.use("search_memory", { text: "kiln" });
      assert.include(JSON.stringify(found.structuredContent), teamItem.head.id);
      assert.notInclude(JSON.stringify(found.structuredContent), privateItem.head.id);
      const undone = yield* rhea.use("undo_memory_change", input);
      assert.deepStrictEqual(undone.structuredContent, { itemId: teamItem.head.id });
      refusedLike(yield* rhea.use("undo_memory_change", input), "Avalon Flow record not found.");
      const { card } = yield* memory.undo(rhea.app, { orgId, ...input, itemId: appItem.head.id });
      assert.deepStrictEqual(
        card.items.map((one) => one.undo),
        ["undone", "undone", null, null],
      );
      assert.deepStrictEqual(writerCalls, [
        { itemId: teamItem.head.id, codingFor: actor.personId },
        { itemId: appItem.head.id, codingFor: null },
      ]);
    }).pipe(Effect.scoped, Effect.provide(roundTwoLayer)),
);
