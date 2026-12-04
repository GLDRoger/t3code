import type { KinOrgId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { KinConnections } from "../connections/ConnectionsService.ts";
import { normalizeAddress } from "../connections/MailSignals.ts";
import { cappedBackoffMs, MINUTE_MS } from "../durations.ts";
import { sectionOnFor } from "../shell/KinShell.ts";
import { listCatchUpPage, queueCatchUpBills } from "../work/billMail/billCatchUp.ts";
import { alertMessage } from "../work/statements/alertMail.ts";
import { ALERT_RETRY_WINDOW, takeAlerts } from "../work/statements/bankAlerts.ts";
import { sendersOf } from "../work/statements/bankSenderRows.ts";

const Progress = Schema.fromJsonString(
  Schema.Struct({
    sender: Schema.String,
    pageToken: Schema.optional(Schema.String),
    failures: Schema.optional(Schema.Number),
  }),
);
const decodeProgress = Schema.decodeUnknownEffect(Progress);
const encodeProgress = Schema.encodeEffect(Progress);
const encodeTruncation = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ unreadBefore: Schema.Number })),
);

export const finishExpiredMailGaps = Effect.fn("KinArrivalFeed.finishExpiredMailGaps")(function* (
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_arrivals SET retry_at = NULL
    WHERE class = 'gap' AND retry_at IS NOT NULL AND noticed_at < ${now - ALERT_RETRY_WINDOW}`;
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
  const readable = connections
    .billMailboxes(orgId, connectionId)
    .pipe(Effect.map((mailboxes) => mailboxes.length > 0));
  if (!(yield* readable)) return;

  const progress = gap.progress === null ? { sender: "" } : yield* decodeProgress(gap.progress);
  const moneyOn = yield* sectionOnFor(orgId, "money");
  const [sender, moreSenders] = yield* sql<{ address: string; bill: number; bank: number }>`
    SELECT address, MAX(bill) AS bill, MAX(bank) AS bank FROM (
      SELECT address, 1 AS bill, 0 AS bank FROM kin_bill_senders
        WHERE org_id = ${orgId} AND state = 'approved' AND ${moneyOn ? 1 : 0} = 1
      UNION ALL
      SELECT address, 0, 1 FROM kin_bank_senders WHERE org_id = ${orgId} AND state = 'approved'
    )
    WHERE address > ${progress.sender}
      OR (${progress.pageToken !== undefined || progress.failures !== undefined ? 1 : 0} = 1 AND address = ${progress.sender})
    GROUP BY address ORDER BY address LIMIT 2`;

  // Manual "since" has no date cap. Use the existing approved bank-alert recovery window
  // for unattended mail, anchored to the restart of reading, not the time of a later retry.
  const from = Math.max(gap.from, gap.to - ALERT_RETRY_WINDOW);
  const checkpoint = (next: string | null, retryAt: number | null) =>
    sql`UPDATE kin_arrivals SET refs_json = ${next}, retry_at = ${retryAt}
      WHERE org_id = ${orgId} AND arrival_id = ${gap.id}
        AND retry_at IS NOT NULL AND refs_json IS ${gap.progress} RETURNING arrival_id`;
  const failures = sender?.address === progress.sender ? (progress.failures ?? 0) : 0;
  const backOff = Effect.fn("KinArrivalFeed.backOffMailGap")(function* (address: string) {
    const at = yield* Clock.currentTimeMillis;
    const next = yield* encodeProgress({ sender: address, failures: failures + 1 });
    yield* checkpoint(next, at + cappedBackoffMs(MINUTE_MS, failures + 1, 30 * MINUTE_MS));
  });
  const listed =
    sender === undefined
      ? undefined
      : yield* Effect.result(
          listCatchUpPage(
            orgId,
            connectionId,
            sender.address,
            from,
            sender.address === progress.sender ? progress.pageToken : undefined,
            { through: gap.to },
          ),
        );
  const found =
    listed?._tag === "Success" && Option.isSome(listed.success) && !("_tag" in listed.success.value)
      ? listed.success.value
      : undefined;
  if (sender !== undefined && found === undefined) {
    yield* backOff(sender.address);
    return;
  }
  const messages = [...new Map(found?.messages.map((one) => [one.messageId, one])).values()];
  if (sender?.bank === 1) {
    // The alert ledger makes reprocessing an unfinished page safe even after a process exit.
    for (const { messageId } of messages) {
      if (!(yield* sendersOf(orgId, sender.address)).has(sender.address)) break;
      const fetched = yield* Effect.result(connections.billMessage(orgId, connectionId, messageId));
      if (fetched._tag === "Failure") {
        yield* backOff(sender.address);
        return;
      }
      const message = fetched.success;
      if (
        message?.receivedAt == null ||
        message.receivedAt < from ||
        message.receivedAt > gap.to ||
        normalizeAddress(message.fromAddress) !== sender.address
      )
        continue;
      yield* takeAlerts(orgId, {
        connectionId,
        threadId: message.threadId,
        messages: alertMessage(message),
        now,
        gapTo: gap.to,
      });
    }
  }

  const nextPage = found?.nextPage ?? null;
  const pending = sender !== undefined && (nextPage !== null || moreSenders !== undefined);
  const next = pending
    ? yield* encodeProgress({
        sender: sender.address,
        ...(nextPage === null
          ? {}
          : {
              pageToken: nextPage,
              ...(failures === 0 ? {} : { failures }),
            }),
      })
    : from > gap.from
      ? yield* encodeTruncation({ unreadBefore: from })
      : null;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* readable)) return;
      const advanced = yield* checkpoint(next, pending ? now + MINUTE_MS : null);
      if (advanced.length === 0 || sender?.bill !== 1 || !(yield* sectionOnFor(orgId, "money")))
        return;
      const [approved] = yield* sql`SELECT 1 FROM kin_bill_senders
        WHERE org_id = ${orgId} AND address = ${sender.address} AND state = 'approved'`;
      if (approved !== undefined) yield* queueCatchUpBills(orgId, sender.address, messages, null);
    }),
  );
});
