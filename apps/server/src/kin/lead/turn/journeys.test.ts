// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalJsonInEffect:off - Paths and an offline fetch guard for a scripted ACP agent.
import {
  AuthKinChatScope,
  AuthSessionId,
  KinAskId,
  KinChatId,
  KinChoiceCardState,
  KinWidgetId,
  KinMemberId,
  KinWakeupId,
  type KinEvent,
  kinRpcAccess,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as TestClock from "effect/testing/TestClock";
import { createPendingAttachmentId } from "../../../attachmentStore.ts";
import {
  recordTestUploadOwner,
  testUploadOwner,
} from "../../../assets/AttachmentUpload.testkit.ts";
import { KinChatHub } from "../../chat/KinChatHub.ts";
import { startAgentWakeup } from "../../chat/WakeupAuthority.testkit.ts";
import { KinConnections } from "../../connections/ConnectionsService.ts";
import { privateTo, PRIVATE_MEMORY } from "../../connections/privateTurn.ts";
import { askTurnText } from "../../questions/KinAsks.ts";
import { started } from "../../questions/KinAsks.testkit.ts";
import { admits } from "../../rpcHandlers.ts";
import { REFUSAL_WORDS } from "../../refusalWords.ts";
import { outsideStamp, OUTSIDE_REFUSAL, OUTSIDE_SCHEDULE_REFUSAL } from "../OutsideContent.ts";
import { KinLeadPrompt } from "../LeadPrompt.ts";
import * as Memory from "../../memory/Memory.ts";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";
import { fullSessionRefusal } from "../AgentSession.ts";
import { SESSION_REFUSAL } from "../Audience.ts";
import {
  company,
  journeyLayer,
  mailbox,
  pickup,
  supplierPage,
  type Call,
} from "./journeys.testkit.ts";

const choiceState = Schema.decodeUnknownSync(KinChoiceCardState);
const page: Call = { name: "web_page", arguments: { url: supplierPage } };
const edit = (path: string, text: string): Call => ({
  name: "file_write",
  arguments: { path, text },
});
type Company = Effect.Success<ReturnType<typeof company>>;
const journey = <E>(
  name: string,
  run: (ctx: Company) => Effect.Effect<void, E, Layer.Success<typeof journeyLayer> | Scope.Scope>,
) =>
  it.effect(name, () =>
    Effect.gen(function* () {
      const offline = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected network in everyday journeys"));
      yield* Effect.addFinalizer(() => Effect.sync(() => offline.mockRestore()));
      yield* TestClock.setTime(started);
      yield* company().pipe(Effect.flatMap(run), Effect.provide(journeyLayer));
    }),
  );

journey(
  "1. Look up prices, then edit a file (known blocked: SESSION_REFUSAL.outside (friction #1))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, fs, cwd, taps } = ctx;
      const lead = yield* agent("Engineering", "engineering");
      yield* ask(lead, "Check Tidewater Freight's prices, then update pricing.txt.");
      const path = NodePath.join(cwd, "pricing.txt");
      yield* fs.writeFileString(path, "Pickup Thursday.");
      const [before, web, write, read] = yield* play(lead.threadId, [
        { name: "file_read", arguments: { path } },
        page,
        edit(path, pickup),
        { name: "file_read", arguments: { path } },
      ]);
      assert.strictEqual(before?.response?.text, "Pickup Thursday.");
      assert.include(JSON.stringify(web?.response?.result), pickup);
      assert.strictEqual(write?.error, "ACP permission refused");
      assert.strictEqual(read?.error, "ACP permission refused");
      assert.strictEqual(yield* fullSessionRefusal(lead.threadId), SESSION_REFUSAL.outside);
      assert.strictEqual(yield* fs.readFileString(path), "Pickup Thursday.");
      assert.strictEqual(taps(), 0);
    }),
);

const shell = (command: string): Call => ({ name: "shell", arguments: { command } });
const mailCall = (connection: string, tool: string, args: Record<string, unknown>): Call => ({
  name: "kin_connection_call",
  arguments: { connection, tool, arguments: args, reason: "For Tidewater Freight's dispatch" },
});
const incoming = (ctx: Company, subject: string, body: string, to = mailbox) =>
  ctx.mail.deliver({ to, from: "arjun@freight.example", subject, body, at: started });
const readMail = (ctx: Company, subject: string, body: string, to = mailbox) =>
  mailCall(to, "mail_read_thread", { threadId: incoming(ctx, subject, body, to).threadId });

journey(
  "2. Read our issue, run tests and fix it (known blocked: shellOutsideRead (friction #2))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, cwd, fs, taps } = ctx;
      const lead = yield* agent("Engineering", "engineering");
      const gh = NodePath.join(cwd, "gh");
      const file = NodePath.join(cwd, "label.txt");
      yield* fs.writeFileString(
        gh,
        '#!/bin/sh\nprintf "Issue 42: change dispatch label to Friday.\\n"\n',
      );
      yield* fs.chmod(gh, 0o755);
      yield* fs.writeFileString(file, "Thursday");
      const wakeupId = yield* ask(
        lead,
        "Read issue 42 on our dispatch repo, run the label test, and fix the label.",
      );
      const [issue, tests, fix] = yield* play(lead.threadId, [
        shell("./gh issue view 42 --repo tidewater/dispatch"),
        shell('test "$(cat label.txt)" = Friday'),
        edit(file, "Friday"),
      ]);
      assert.deepStrictEqual(issue?.response, {
        exitCode: 0,
        output: "Issue 42: change dispatch label to Friday.\n",
      });
      assert.match((yield* outsideStamp({ ...lead, wakeupId })) ?? "", /^web:github\.com/);
      assert.strictEqual(tests?.error, "ACP permission refused");
      assert.strictEqual(fix?.error, "ACP permission refused");
      assert.strictEqual(yield* fs.readFileString(file), "Thursday");
      assert.strictEqual(taps(), 0);
    }),
);

journey(
  "3. Hand off an email to Engineering (known blocked: inheritOutside (friction #6))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, sql, fs, cwd, taps } = ctx;
      const finance = yield* agent("Finance", "finance");
      const engineering = yield* agent("Engineering", "engineering");
      yield* ask(
        finance,
        "Check Tidewater Freight's email, then ask Engineering to update the label.",
      );
      const [read, handoff] = yield* play(finance.threadId, [
        readMail(ctx, "Pickup", "Update the label to Friday."),
        {
          name: "kin_hand_off",
          arguments: {
            to: "Engineering",
            request: "Set the dispatch label to Friday.",
            wantsAnswer: false,
          },
        },
      ]);
      assert.include(JSON.stringify(read), "Update the label to Friday.");
      assert.deepInclude(handoff?.response?.result?.structuredContent, {
        passed: true,
        to: "Engineering",
      });
      const wakeupId = yield* startAgentWakeup({ ...engineering, queued: true });
      const events = yield* sql<{
        json: string;
      }>`SELECT json FROM kin_events WHERE wakeup_id = ${wakeupId}`;
      assert.isNotEmpty(events);
      // Building the receiving turn's prompt is where the product carries the mark over.
      yield* KinLeadPrompt.use((prompt) =>
        prompt.build({
          ...engineering,
          wakeupId: KinWakeupId.make(wakeupId),
          events: events.map((event) => JSON.parse(event.json) as KinEvent),
          memoryHead: "fixture",
          lane: { chatId: engineering.chatId, mode: "reply" },
        }),
      ).pipe(
        Effect.provide(
          KinLeadPrompt.layer.pipe(
            Layer.provide(
              Layer.mock(Memory.Memory)({
                readPromptSnapshot: () =>
                  Effect.succeed({ rules: "", index: "", items: [], bodies: new Map() }),
                query: () => Effect.succeed([]),
              }),
            ),
            Layer.provide(Layer.succeedContext(ctx.services)),
          ),
        ),
      );
      assert.isDefined(yield* outsideStamp({ ...engineering, wakeupId }));
      const [write] = yield* play(engineering.threadId, [edit("label.txt", "Friday")]);
      assert.strictEqual(yield* fullSessionRefusal(engineering.threadId), SESSION_REFUSAL.outside);
      assert.strictEqual(write?.error, "ACP permission refused");
      assert.isFalse(yield* fs.exists(NodePath.join(cwd, "label.txt")));
      assert.strictEqual(taps(), 0);
    }),
);

journey("4. Ask Meera which day to use, then update dispatch", (ctx) =>
  Effect.gen(function* () {
    const { agent, ask, play, chat, sql, meera, tap, taps, fs, cwd } = ctx;
    const lead = yield* agent("Engineering", "engineering");
    yield* ask(
      lead,
      "Ask Meera whether pickup is Friday or Monday, then update the dispatch file.",
    );
    const [asked] = yield* play(lead.threadId, [
      {
        name: "kin_ask",
        arguments: {
          to: "Meera",
          question: "Which day can Tidewater Freight collect?",
          answers: [{ label: "Friday" }, { label: "Monday" }],
        },
      },
    ]);
    const answer = asked?.response?.result?.structuredContent;
    if (!Predicate.hasProperty(answer, "askId") || typeof answer.askId !== "string")
      return yield* Effect.die(`Question was not posted: ${JSON.stringify(asked)}`);
    const { askId } = answer;
    const { widget } = yield* chat.readAsk([meera], askId);
    yield* tap(
      chat.act(meera, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId: "choose",
        value: "option-1",
        clientActionId: "meera-picked-friday",
      }),
    );
    const wakeupId = yield* startAgentWakeup({ ...lead, queued: true });
    const events = yield* sql<{ chatId: KinChatId }>`
      SELECT json_extract(json, '$.chatId') AS "chatId" FROM kin_events
      WHERE wakeup_id = ${wakeupId} AND dedupe_key = ${`ask:${askId}:answered`}`;
    assert.lengthOf(events, 1);
    const heard = yield* askTurnText({
      ...lead,
      askId: KinAskId.make(askId),
      chatId: events[0]!.chatId,
      ending: "answered",
    });
    const day = heard?.match(/: (Friday|Monday)\./)?.[1];
    assert.strictEqual(day, "Friday");
    const [write] = yield* play(lead.threadId, [edit("dispatch.txt", day ?? "")]);
    assert.isUndefined(write?.error);
    assert.strictEqual(yield* fs.readFileString(NodePath.join(cwd, "dispatch.txt")), "Friday");
    assert.strictEqual(taps(), 1);
  }),
);

journey(
  "5. Zoya asks in a shared chat to correct a typo (known blocked: SESSION_REFUSAL.shared (friction #7))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, zoya, fs, cwd, taps, repo, orgId, rhea } = ctx;
      const lead = yield* agent("Engineering", "engineering", true);
      const chatId = KinChatId.make("dispatch-team");
      yield* repo.createChat({
        orgId,
        chatId,
        kind: "team_group",
        title: "Dispatch",
        directKey: null,
        teamId: null,
        lastMessageAt: null,
        createdAt: "2026-11-27T12:00:00.000Z",
        archivedAt: null,
      });
      for (const principal of [rhea, zoya, { _tag: "agent", agentId: lead.agentId } as const]) {
        yield* repo.addMember({
          orgId,
          chatId,
          memberId: KinMemberId.make(
            principal._tag === "person" ? principal.personId : principal.agentId,
          ),
          principal,
          role: "member",
          joinedAt: "2026-11-27T12:00:00.000Z",
          leftAt: null,
          mutedUntil: null,
        });
      }
      yield* ask(lead, "Fix the typo in the dispatch instructions.", zoya, chatId);
      const path = NodePath.join(cwd, "dispatch.txt");
      yield* fs.writeFileString(path, "Freigth");
      const [write] = yield* play(lead.threadId, [edit(path, "Freight")]);
      assert.strictEqual(yield* fullSessionRefusal(lead.threadId), SESSION_REFUSAL.shared);
      assert.strictEqual(write?.error, "ACP permission refused");
      assert.strictEqual(yield* fs.readFileString(path), "Freigth");
      assert.strictEqual(taps(), 0);
    }),
);

journey(
  "6. Zoya submits a taxi receipt (known blocked: SHARED_TOOLS and owner_level (friction #8 and #9))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, play, chat, zoya, orgId, services, sql, fs, attachmentsDir, taps } = ctx;
      const lead = yield* agent("Finance", "finance", true);
      const direct = yield* chat.createDirect(zoya, { orgId, agentId: lead.agentId });
      const sessionId = AuthSessionId.make("zoya-session");
      const uploader = testUploadOwner(sessionId);
      const id = createPendingAttachmentId("pdf");
      const receipt = "%PDF-1.4 Tidewater Freight taxi receipt";
      yield* fs.writeFileString(NodePath.join(attachmentsDir, `${id}.pdf`), receipt);
      recordTestUploadOwner(attachmentsDir, id, uploader);
      const message = yield* chat.send(zoya, {
        chatId: direct.chatId,
        clientMessageId: "zoya-receipt",
        uploader,
        body: "Please enter my taxi receipt for the Tidewater Freight visit.",
        attachments: [
          {
            id,
            type: "file",
            name: "taxi.pdf",
            mimeType: "application/pdf",
            sizeBytes: receipt.length,
          },
        ],
      });
      assert.strictEqual(message.attachments?.[0]?.name, "taxi.pdf");
      yield* startAgentWakeup({ ...lead, message });
      const [list, add] = yield* play(lead.threadId, [
        { name: "tools/list" },
        { name: "bills_add", arguments: { paidBy: "me" } },
      ]);
      assert.include(JSON.stringify(list), "kin_ask");
      assert.notInclude(JSON.stringify(list), '"name":"bills_add"');
      assert.strictEqual(add?.response?.error?.message, "Tool 'bills_add' not found");
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES (${sessionId}, ${orgId}, ${zoya.personId}, 0)`;
      const rpc = yield* admits(
        {
          sessionId,
          subject: "browser",
          method: "browser-session-cookie",
          scopes: [AuthKinChatScope],
        },
        Option.some(services),
        kinRpcAccess("kin.bills.add"),
      ).pipe(Effect.flip);
      assert.strictEqual(rpc.message, REFUSAL_WORDS.ownerOnly);
      assert.deepStrictEqual(yield* sql`SELECT 1 FROM kin_bill_reads`, []);
      assert.strictEqual(taps(), 0);
    }),
);

journey(
  "7. Read the newsletter and set up a weekly summary (known blocked: OUTSIDE_TOOLS.kin_schedule (friction #10))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, sql, taps } = ctx;
      const lead = yield* agent("Finance", "finance");
      yield* ask(lead, "Read the port newsletter, then summarize it for me every Monday at 09:00.");
      const [read, scheduled] = yield* play(lead.threadId, [
        readMail(ctx, "Port newsletter", "Starting Friday, gate 3 is closed."),
        {
          name: "kin_schedule",
          arguments: {
            what: "Summarize the port newsletter",
            at: "09:00",
            days: [1],
            chatId: lead.chatId,
          },
        },
      ]);
      assert.include(JSON.stringify(read), "gate 3 is closed");
      assert.strictEqual(scheduled?.response?.error?.message, OUTSIDE_SCHEDULE_REFUSAL);
      assert.deepStrictEqual(yield* sql`SELECT 1 FROM kin_schedules`, []);
      assert.deepStrictEqual(yield* sql`SELECT 1 FROM kin_asks WHERE ending IS NULL`, []);
      assert.strictEqual(taps(), 0);
    }),
);

journey(
  "8. Start, check and cancel a build after a web read (known blocked: OUTSIDE_TOOLS task_status and task_cancel (friction #4))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, buildStatus, taps } = ctx;
      const lead = yield* agent("Engineering", "engineering");
      yield* ask(
        lead,
        "Start a label build. If the new prices are already published, check on it and cancel it.",
      );
      const args = { taskId: "$from:0:taskId" };
      const [start, status, web, statusAfter, cancel] = yield* play(lead.threadId, [
        { name: "delegate_task", arguments: { task: "Build the dispatch labels" } },
        { name: "task_status", arguments: args },
        page,
        { name: "task_status", arguments: args },
        { name: "task_cancel", arguments: args },
      ]);
      assert.deepInclude(start?.response?.result?.structuredContent, { status: "running" });
      assert.deepInclude(status?.response?.result?.structuredContent, { status: "running" });
      assert.include(JSON.stringify(web), pickup);
      assert.strictEqual(statusAfter?.response?.error?.message, OUTSIDE_REFUSAL);
      assert.strictEqual(cancel?.response?.error?.message, OUTSIDE_REFUSAL);
      assert.strictEqual(buildStatus(), "running");
      assert.strictEqual(taps(), 0);
    }),
);

journey(
  "9. Remember an address from Rhea's own mailbox (known blocked: privateRefusal PRIVATE_MEMORY (friction #13))",
  (ctx) =>
    Effect.gen(function* () {
      const { agent, ask, play, rhea, orgId, services, mail, taps } = ctx;
      const own = "rhea@personal.example";
      const connections = Context.get(services, KinConnections);
      mail.addAccount({ provider: "google", address: own, name: "Rhea" });
      const signIn = yield* connections.mineSignInStart([rhea], {
        orgId,
        service: "google",
        returnTo: "web",
        another: true,
      });
      yield* connections.mineSignInFinish([rhea], {
        orgId,
        response: mail.approve(signIn.authorizationUrl, own),
      });
      const lead = yield* agent("Finance", "finance");
      const wakeupId = yield* ask(
        lead,
        "Read the supplier address in my own mailbox and remember it.",
      );
      const [read, memory] = yield* play(lead.threadId, [
        readMail(ctx, "New office", "Dispatch desk: 42 Juniper Way.", own),
        {
          name: "memory_write",
          arguments: {
            op: "create",
            item: { title: "Dispatch desk", kind: "fact", body: "42 Juniper Way", sensitive: true },
          },
        },
      ]);
      assert.include(JSON.stringify(read), "42 Juniper Way");
      assert.strictEqual(yield* privateTo({ orgId, wakeupId }), rhea.personId);
      assert.strictEqual(memory?.response?.error?.message, PRIVATE_MEMORY("Rhea"));
      assert.strictEqual(taps(), 0);
    }),
);

journey("10. Draft and send an email with one Confirm", (ctx) =>
  Effect.gen(function* () {
    const { agent, ask, play, mail, rhea, orgId, services, sql, tap, taps } = ctx;
    const connections = Context.get(services, KinConnections);
    const lead = yield* agent("Finance", "finance");
    yield* ask(lead, "Send Arjun a note confirming the new pickup day.");
    const subject = "Pickup day confirmed";
    const body = "Tidewater Freight will collect on Friday.";
    const [draft] = yield* play(lead.threadId, [
      mailCall(mailbox, "mail_send", {
        to: ["arjun@freight.example"],
        subject,
        body,
      }),
    ]);
    assert.include(JSON.stringify(draft?.response?.result), "Confirm");
    assert.strictEqual(taps(), 0);
    assert.deepStrictEqual(mail.sent(), []);
    const cards = yield* sql<{ askId: string; widgetId: string }>`
      SELECT ask_id AS "askId", widget_id AS "widgetId" FROM kin_connection_asks`;
    assert.lengthOf(cards, 1);
    const { askId, widgetId } = cards[0]!;
    assert.deepStrictEqual(yield* connections.sendAsk(orgId, askId), {
      state: "failed",
      reason: "This was not confirmed, so nothing was sent.",
    });
    assert.deepStrictEqual(mail.sent(), []);
    const widget = Option.getOrThrow(
      yield* ctx.repo.getWidget({ orgId, widgetId: KinWidgetId.make(widgetId) }),
    );
    const state = choiceState(widget.state);
    const confirm = state.options.find((option) => option.label === "Confirm");
    assert.isDefined(confirm);
    const updates = yield* Context.get(services, KinChatHub).subscribeAll;
    yield* tap(
      ctx.chat.act(rhea, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId: "choose",
        value: confirm.optionId,
        clientActionId: "confirm-pickup-mail",
      }),
    );
    const sent = yield* updates.pipe(
      Stream.filter((event) => event.type === "widget.updated"),
      Stream.filter((event) => event.widget.widgetId === widgetId),
      Stream.map((event) => choiceState(event.widget.state).send?.outcome),
      Stream.filter(
        (outcome): outcome is NonNullable<typeof outcome> =>
          outcome != null && outcome.state !== "sending",
      ),
      Stream.runHead,
    );
    assert.strictEqual(Option.getOrThrow(sent).state, "sent");
    assert.lengthOf(mail.sent(), 1);
    assert.deepInclude(mail.sent()[0], { subject, body, to: ["arjun@freight.example"] });
    assert.strictEqual(taps(), 1);
  }),
);
