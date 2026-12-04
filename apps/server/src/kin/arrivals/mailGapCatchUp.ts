import { KinChatError, type KinMailGapCatchUp, type KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { KinConnections, type BillSearchMessage } from "../connections/ConnectionsService.ts";
import { receivedAfter } from "../connections/MailProvider.ts";
import { normalizeAddress } from "../connections/MailSignals.ts";
import { cappedBackoffMs, DAY_MS, MINUTE_MS } from "../durations.ts";
import { senseAfresh } from "../pulse/lastTick.ts";
import { sectionOnFor } from "../shell/KinShell.ts";
import {
  CATCH_UP_MAIL_LIMIT,
  listCatchUpPage,
  queueCatchUpBills,
} from "../work/billMail/billCatchUp.ts";
import { alertMessage } from "../work/statements/alertMail.ts";
import { ALERT_RETRY_WINDOW, takeAlerts } from "../work/statements/bankAlerts.ts";
import { sendersOf } from "../work/statements/bankSenderRows.ts";

const Progress = Schema.fromJsonString(
  Schema.Struct({
    sender: Schema.optional(Schema.String),
    pageToken: Schema.optional(Schema.String),
    failures: Schema.optional(Schema.Number),
    errorKind: Schema.optional(Schema.String),
    skipped: Schema.optional(
      Schema.Array(Schema.Struct({ sender: Schema.String, errorKind: Schema.String })),
    ),
    billsFrom: Schema.optional(Schema.Number),
    bankAlertsFrom: Schema.optional(Schema.Number),
    bills: Schema.optional(Schema.Number),
    bankAlerts: Schema.optional(Schema.Number),
    finishedAt: Schema.optional(Schema.Number),
    gaveUpAt: Schema.optional(Schema.Number),
    since: Schema.optional(Schema.Number),
    pageAfter: Schema.optional(
      Schema.Struct({ receivedAt: Schema.Number, messageId: Schema.String }),
    ),
  }),
);
const decodeProgress = Schema.decodeUnknownEffect(Progress);
const readProgress = Schema.decodeUnknownOption(Progress);
const encodeProgress = Schema.encodeEffect(Progress);

const BILL_GAP_WINDOW = 90 * DAY_MS;
const SENDER_FAILURE_LIMIT = 5;
const byPageOrder = (
  a: Pick<BillSearchMessage, "receivedAt" | "messageId">,
  b: Pick<BillSearchMessage, "receivedAt" | "messageId">,
) =>
  b.receivedAt - a.receivedAt ||
  (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0);

/** What a gap row's catch-up has come to, for the people shown the gap; none for an older row. */
export const mailGapCatchUpOf = (row: {
  readonly retryAt: number | null;
  readonly refsJson: string | null;
}): KinMailGapCatchUp | undefined => {
  const progress = row.refsJson === null ? {} : Option.getOrUndefined(readProgress(row.refsJson));
  if (progress === undefined) return undefined;
  // A catch-up from before counts were kept has a window but no count: null, not zero.
  const found = {
    ...(progress.billsFrom === undefined ? {} : { bills: progress.bills ?? null }),
    ...(progress.bankAlertsFrom === undefined ? {} : { bankAlerts: progress.bankAlerts ?? null }),
  };
  if (progress.gaveUpAt !== undefined || (progress.finishedAt !== undefined && progress.skipped))
    return { state: "stopped", ...found };
  if (progress.finishedAt !== undefined) return { state: "done", ...found };
  if (row.retryAt === null) return undefined;
  return {
    state:
      progress.failures !== undefined || progress.errorKind !== undefined ? "retrying" : "looking",
  };
};

const isChatError = Schema.is(KinChatError);
export const gapErrorKind = (error: unknown) => {
  if (isChatError(error)) return error.reason;
  if (isSqlError(error)) return error.reason._tag;
  return Schema.isSchemaError(error) ? "SchemaError" : "unknown";
};

const logFailure = (orgId: KinOrgId, connectionId: string, failed: string, skipped = false) =>
  Effect.logWarning(
    "Kin couldn't catch up a mailbox gap",
    skipped ? { skipped: failed } : { orgId, connectionId, failed },
  );

export const finishExpiredMailGaps = Effect.fn("KinArrivalFeed.finishExpiredMailGaps")(function* (
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const refs = sql`CASE WHEN json_valid(refs_json) THEN refs_json ELSE '{}' END`;
  const ended = yield* sql<{ orgId: KinOrgId }>`UPDATE kin_arrivals SET retry_at = NULL,
      refs_json = json_set(${refs}, '$.gaveUpAt', ${now},
        '$.errorKind', COALESCE(json_extract(${refs}, '$.errorKind'), 'deadline'))
    WHERE class = 'gap' AND retry_at IS NOT NULL AND noticed_at < ${now - ALERT_RETRY_WINDOW}
    RETURNING org_id AS "orgId"`;
  for (const orgId of new Set(ended.map((row) => row.orgId))) yield* senseAfresh(orgId);
});

// The scheduler serializes this sweep. A gap's retry_at is its pending marker; refs_json
// checkpoints the next page. Bill queueing and progress commit together.
export const catchUpMailGap = Effect.fn("KinArrivalFeed.catchUpGap")(function* (
  orgId: KinOrgId,
  connectionId: string,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const [gap] = yield* sql<{ id: string; from: number; to: number; progress: string | null }>`
    SELECT arrival_id AS id, received_at AS "from", noticed_at AS "to", refs_json AS progress
    FROM kin_arrivals WHERE org_id = ${orgId} AND connection_id = ${connectionId}
      AND class = 'gap' AND state = 'settled' AND retry_at <= ${now}
    ORDER BY noticed_at, arrival_id LIMIT 1`;
  if (gap === undefined) return;
  if (now - gap.to > ALERT_RETRY_WINDOW) {
    yield* finishExpiredMailGaps(now);
    return;
  }
  const completed = yield* runPage(orgId, connectionId, gap, now).pipe(
    Effect.tapError((error) =>
      sql`UPDATE kin_arrivals SET refs_json = json_set(
          CASE WHEN json_valid(refs_json) THEN refs_json ELSE '{}' END,
          '$.errorKind', ${gapErrorKind(error)})
        WHERE org_id = ${orgId} AND arrival_id = ${gap.id}
          AND retry_at IS NOT NULL AND refs_json IS ${gap.progress}`.pipe(Effect.ignore),
    ),
    Effect.timeoutOption(gap.to + ALERT_RETRY_WINDOW - now + 1),
  );
  if (Option.isNone(completed)) yield* finishExpiredMailGaps(yield* Clock.currentTimeMillis);
});

const runPage = Effect.fn("KinArrivalFeed.readGapPage")(function* (
  orgId: KinOrgId,
  connectionId: string,
  gap: { id: string; from: number; to: number; progress: string | null },
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const connections = yield* KinConnections;
  const mailboxes = connections.billMailboxes(orgId, connectionId);
  const [mailbox] = yield* mailboxes;
  if (mailbox === undefined) {
    // Until the mailbox can be searched again (its Search setting), the gap reads as retrying.
    yield* sql`UPDATE kin_arrivals SET refs_json = json_set(
        CASE WHEN json_valid(refs_json) THEN refs_json ELSE '{}' END, '$.errorKind', 'not_searchable')
      WHERE org_id = ${orgId} AND arrival_id = ${gap.id}
        AND retry_at IS NOT NULL AND refs_json IS ${gap.progress}`;
    return;
  }

  const progress = gap.progress === null ? {} : yield* decodeProgress(gap.progress);
  const lastSender = progress.sender ?? "";
  const moneyOn = yield* sectionOnFor(orgId, "money");
  const [sender, moreSenders] = yield* sql<{ address: string; bill: number; bank: number }>`
    SELECT address, MAX(bill) AS bill, MAX(bank) AS bank FROM (
      SELECT address, 1 AS bill, 0 AS bank FROM kin_bill_senders
        WHERE org_id = ${orgId} AND state = 'approved' AND ${moneyOn ? 1 : 0} = 1
      UNION ALL
      SELECT address, 0, 1 FROM kin_bank_senders WHERE org_id = ${orgId} AND state = 'approved'
    )
    WHERE address > ${lastSender}
      OR (${progress.pageToken !== undefined || progress.pageAfter !== undefined || progress.failures !== undefined ? 1 : 0} = 1 AND address = ${lastSender})
    GROUP BY address ORDER BY address LIMIT 2`;

  const earliest = Math.max(gap.from, mailbox.ownUntil === null ? -Infinity : mailbox.ownUntil + 1);
  const billsFrom = Math.max(earliest, gap.to - BILL_GAP_WINDOW);
  const bankFrom = Math.max(earliest, gap.to - ALERT_RETRY_WINDOW);
  const from = sender?.bill === 1 ? billsFrom : bankFrom;
  const sameListing = sender?.address === progress.sender && from === progress.since;
  const pageToken = sameListing ? progress.pageToken : undefined;
  const pageAfter = sameListing ? progress.pageAfter : undefined;
  const checkpoint = (next: string | null, retryAt: number | null) =>
    sql`UPDATE kin_arrivals SET refs_json = ${next}, retry_at = ${retryAt}
      WHERE org_id = ${orgId} AND arrival_id = ${gap.id}
        AND retry_at IS NOT NULL AND refs_json IS ${gap.progress} RETURNING arrival_id`;
  const failures = sender?.address === progress.sender ? (progress.failures ?? 0) : 0;
  const coverage = {
    ...(progress.billsFrom === undefined ? {} : { billsFrom: progress.billsFrom }),
    ...(progress.bankAlertsFrom === undefined ? {} : { bankAlertsFrom: progress.bankAlertsFrom }),
    ...(progress.skipped === undefined ? {} : { skipped: progress.skipped }),
    ...(progress.billsFrom !== undefined && progress.bills === undefined
      ? {}
      : { bills: progress.bills ?? 0 }),
  };
  let alertsTaken = 0;
  const alertsFound = () =>
    progress.bankAlertsFrom !== undefined && progress.bankAlerts === undefined
      ? {}
      : { bankAlerts: (progress.bankAlerts ?? 0) + alertsTaken };
  const backOff = Effect.fn("KinArrivalFeed.backOffMailGap")(function* (
    address: string,
    errorKind: string,
  ) {
    const nextFailures = failures + 1;
    const skipped = nextFailures >= SENDER_FAILURE_LIMIT;
    if (!skipped) yield* logFailure(orgId, connectionId, errorKind);
    const at = yield* Clock.currentTimeMillis;
    const next = yield* encodeProgress({
      ...coverage,
      ...alertsFound(),
      sender: address,
      ...(skipped
        ? { skipped: [...(progress.skipped ?? []), { sender: address, errorKind }] }
        : { failures: nextFailures }),
      errorKind,
    });
    const advanced = yield* checkpoint(
      next,
      at + cappedBackoffMs(MINUTE_MS, nextFailures, 30 * MINUTE_MS),
    );
    if (skipped && advanced.length > 0) yield* logFailure(orgId, connectionId, errorKind, true);
  });
  const listed =
    sender === undefined || from > gap.to
      ? undefined
      : yield* Effect.result(
          listCatchUpPage(orgId, connectionId, sender.address, from, pageToken, {
            through: gap.to,
          }),
        );
  const found =
    listed?._tag === "Success" && Option.isSome(listed.success) && !("_tag" in listed.success.value)
      ? listed.success.value
      : undefined;
  if (sender !== undefined && listed !== undefined && found === undefined) {
    const kind =
      listed._tag === "Failure"
        ? gapErrorKind(listed.failure)
        : Option.isNone(listed.success)
          ? "timeout"
          : "throttled";
    yield* backOff(sender.address, kind);
    return;
  }
  // Gmail can return more messages than its thread page size.
  const candidates = [...new Map(found?.messages.map((one) => [one.messageId, one])).values()]
    .filter((one) => pageAfter === undefined || byPageOrder(one, pageAfter) > 0)
    .sort(byPageOrder);
  const messages = candidates.slice(0, CATCH_UP_MAIL_LIMIT);
  const pageContinues = candidates.length > messages.length;
  if (sender?.bank === 1) {
    // The alert ledger makes reprocessing an unfinished page safe even after a process exit.
    for (const { messageId, receivedAt } of messages) {
      if (receivedAt < bankFrom) continue;
      if (!(yield* sendersOf(orgId, sender.address)).has(sender.address)) break;
      const fetched = yield* Effect.result(connections.billMessage(orgId, connectionId, messageId));
      if (fetched._tag === "Failure") {
        yield* backOff(sender.address, gapErrorKind(fetched.failure));
        return;
      }
      const message = fetched.success;
      if (
        message?.receivedAt == null ||
        message.receivedAt < bankFrom ||
        message.receivedAt > gap.to ||
        normalizeAddress(message.fromAddress) !== sender.address
      )
        continue;
      const taken = yield* takeAlerts(orgId, {
        connectionId,
        threadId: message.threadId,
        messages: alertMessage(message),
        now,
        gapTo: gap.to,
      });
      alertsTaken += taken.recorded;
    }
  }

  const nextPage = pageContinues ? pageToken : (found?.nextPage ?? undefined);
  const last = pageContinues ? messages.at(-1) : undefined;
  const more = nextPage !== undefined || last !== undefined;
  const pending = sender !== undefined && (more || moreSenders !== undefined);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const [current] = yield* mailboxes;
      if (current === undefined) return;
      const billApproved =
        sender?.bill === 1 &&
        (yield* sectionOnFor(orgId, "money")) &&
        (yield* sql`SELECT 1 FROM kin_bill_senders
          WHERE org_id = ${orgId} AND address = ${sender.address} AND state = 'approved'`).length >
          0;
      const bankApproved =
        sender?.bank === 1 && (yield* sendersOf(orgId, sender.address)).has(sender.address);
      const windows = {
        ...coverage,
        ...alertsFound(),
        ...(found !== undefined && billApproved ? { billsFrom } : {}),
        ...(found !== undefined && bankApproved && bankFrom <= gap.to
          ? { bankAlertsFrom: bankFrom }
          : {}),
      };
      const next = yield* encodeProgress(
        pending
          ? {
              ...windows,
              sender: sender.address,
              ...(more ? { since: from } : {}),
              ...(nextPage === undefined ? {} : { pageToken: nextPage }),
              ...(last === undefined
                ? {}
                : {
                    pageAfter: { receivedAt: last.receivedAt, messageId: last.messageId },
                  }),
              ...(more && failures > 0 ? { failures } : {}),
              ...(more && sender.address === lastSender && progress.errorKind !== undefined
                ? { errorKind: progress.errorKind }
                : {}),
            }
          : { ...windows, finishedAt: yield* Clock.currentTimeMillis },
      );
      const advanced = yield* checkpoint(next, pending ? now + MINUTE_MS : null);
      if (advanced.length > 0 && !pending) yield* senseAfresh(orgId);
      if (advanced.length === 0 || !billApproved) return;
      const queued = yield* queueCatchUpBills(
        orgId,
        sender.address,
        messages.filter((message) => receivedAfter(message.receivedAt, current.ownUntil)),
        null,
      );
      if (queued > 0)
        yield* sql`UPDATE kin_arrivals SET refs_json = json_set(refs_json, '$.bills',
            json_extract(refs_json, '$.bills') + ${queued})
          WHERE org_id = ${orgId} AND arrival_id = ${gap.id}
            AND json_extract(refs_json, '$.bills') IS NOT NULL`;
    }),
  );
});
