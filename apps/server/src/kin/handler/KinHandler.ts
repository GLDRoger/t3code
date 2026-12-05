import { KinOrgId, KinTriggerFired, type KinTriggerFireId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError } from "../../persistence/Errors.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { triggerBackoffMs } from "../durations.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as Inbox from "../triggers/KinTriggerInbox.ts";
import { KinDeferralSweep, makeDeferral } from "./kinds/deferral.ts";
import { makeNativeTask } from "./kinds/nativeTask.ts";
import { makeReminder } from "./kinds/reminder.ts";
import { makeTask } from "./kinds/task.ts";
import { GIVE_UP_MS } from "./stale.ts";

export class KinHandlerError extends Schema.TaggedError<KinHandlerError>()("KinHandlerError", {
  orgId: KinOrgId,
  cause: Schema.Defect(),
}) {}

export class KinHandler extends Context.Service<
  KinHandler,
  {
    readonly drain: (orgId: KinOrgId) => Effect.Effect<void, KinHandlerError>;
    readonly drainNative: (orgId: KinOrgId) => Effect.Effect<void, KinHandlerError>;
  }
>()("t3/kin/handler/KinHandler") {}

const decodeFire = Schema.decodeUnknownEffect(Schema.fromJsonString(KinTriggerFired));
const Outcome = Schema.Struct({
  outcome: Schema.Literals(["queued", "posted", "skipped", "failed"]),
  reason: Schema.optional(Schema.String),
});
const encodeOutcome = Schema.encodeEffect(Schema.fromJsonString(Outcome));
const isDecodeError = Schema.is(PersistenceDecodeError);
const isPermanent = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    if (Schema.isSchemaError(current) || isDecodeError(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

type FireError = { readonly _tag: string };
type Committed = { readonly afterCommit?: Effect.Effect<void, FireError> };
type Act = Effect.Effect<(typeof Outcome.Type & Committed) | undefined, FireError>;
type Prepared = { readonly act: Act | undefined; readonly title?: string };

interface Kind {
  readonly prepare: (
    fire: KinTriggerFired,
    now: number,
  ) => Effect.Effect<Prepared | undefined, FireError>;
  readonly failureMessage: string;
  readonly stage?: (orgId: KinOrgId) => Effect.Effect<void, FireError>;
  readonly giveUp?: (
    fire: KinTriggerFired,
    now: number,
    permanent: boolean,
    title?: string,
  ) => Effect.Effect<void, FireError>;
  readonly checkAgainAt?: (fire: KinTriggerFired) => number;
}

const fireWarning = (fireId: KinTriggerFireId) =>
  Effect.logWarning("Kin handler could not process fire", { fireId });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ticks = yield* Scheduler.Scheduler;
  const sweeps = yield* KinDeferralSweep;
  const task = yield* makeTask;
  const nativeTask = yield* makeNativeTask();
  const native: Kind = {
    ...nativeTask,
    prepare: (fire, now) => nativeTask.prepare(fire, now).pipe(Effect.map((act) => ({ act }))),
  };
  const kinds: ReadonlyArray<
    Kind & { readonly matches: (payload: KinTriggerFired["payload"]) => boolean }
  > = [
    yield* makeReminder(),
    yield* makeDeferral(),
    {
      ...task,
      prepare: (fire, now) => task.prepare(fire, now).pipe(Effect.map((act) => ({ act }))),
    },
  ];
  const processFire = Effect.fn("KinHandler.processFire")(function* (
    kind: Kind,
    fire: KinTriggerFired,
    now: number,
    attempt: number,
  ) {
    const prepared = yield* Effect.result(kind.prepare(fire, now));
    if (prepared._tag === "Success" && prepared.success === undefined) return undefined;
    const act: Act | undefined =
      prepared._tag === "Success" ? prepared.success?.act : Effect.fail(prepared.failure);
    if (act === undefined) return false;
    const committed = yield* sql.withTransaction(
      Effect.gen(function* (): Effect.fn.Return<Committed | undefined, FireError> {
        const { orgId, fireId } = fire;
        if (!(yield* Inbox.fireOpen(sql, orgId, fireId))) return undefined;
        const [current] = yield* sql<{ attempts: number; retryAt: number | null }>`
          SELECT attempts, retry_at AS "retryAt" FROM kin_trigger_inbox
          WHERE org_id = ${orgId} AND fire_id = ${fireId}`;
        if (current?.attempts !== attempt || (current.retryAt !== null && current.retryAt > now))
          return undefined;
        // Roll back a failed act before recording its retry in the enclosing transaction.
        const acted = yield* sql.withTransaction(act).pipe(Effect.result);
        if (acted._tag === "Success") {
          if (acted.success === undefined) return undefined;
          const { afterCommit, ...outcome } = acted.success;
          yield* sql`UPDATE kin_trigger_inbox SET consumed_at = ${now},
              outcome_json = ${yield* encodeOutcome(outcome)}, retry_at = NULL
              WHERE org_id = ${orgId} AND fire_id = ${fireId}`;
          return afterCommit === undefined ? {} : { afterCommit };
        }
        const attempts = attempt + 1;
        const dueAt = Date.parse(fire.dueAt);
        const permanent = isPermanent(acted.failure);
        const terminal = permanent || now - dueAt > GIVE_UP_MS;
        if (terminal && kind.giveUp !== undefined)
          yield* kind.giveUp(
            fire,
            now,
            permanent,
            prepared._tag === "Success" ? prepared.success?.title : undefined,
          );
        const logger = terminal || attempts === 1 ? Effect.logWarning : Effect.logDebug;
        yield* logger(kind.failureMessage, {
          orgId,
          fireId,
          cause: acted.failure,
          failures: attempts,
          disposition: terminal ? "consumed" : "retry",
        });
        const deadline = Math.min(dueAt + GIVE_UP_MS + 1, kind.checkAgainAt?.(fire) ?? Infinity);
        const retryAt = Math.min(
          now + triggerBackoffMs(attempts),
          deadline > now ? deadline : Infinity,
        );
        const outcome = terminal
          ? yield* encodeOutcome({
              outcome: "failed",
              reason: permanent ? "invalid data" : "time passed",
            })
          : null;
        yield* sql`UPDATE kin_trigger_inbox SET outcome_json = ${outcome}, attempts = ${attempts},
          consumed_at = ${terminal ? now : null}, retry_at = ${terminal ? null : retryAt}
          WHERE org_id = ${orgId} AND fire_id = ${fireId}`;
        return {};
      }),
    );
    if (committed?.afterCommit !== undefined) yield* committed.afterCommit;
    return committed !== undefined;
  });
  const decodePending = (
    orgId: KinOrgId,
    row: { readonly payload: string; readonly fireId: KinTriggerFireId },
  ) =>
    decodeFire(row.payload).pipe(
      Effect.filterOrFail(
        (fire) => fire.orgId === orgId && fire.fireId === row.fireId,
        () => undefined,
      ),
    );
  const drainNative = Effect.fn("KinHandler.drainNative")(
    function* (orgId: KinOrgId) {
      const now = yield* Clock.currentTimeMillis;
      // Keep the native pass's order and quota independent of reminders and memory tasks.
      const fires = yield* Inbox.listPendingHandlerRows(sql, orgId, now, 100, undefined, true);
      for (const row of fires)
        yield* decodePending(orgId, row).pipe(
          Effect.flatMap((fire) => processFire(native, fire, now, row.attempts)),
          Effect.catch((cause) =>
            Effect.logWarning(native.failureMessage, { orgId, fireId: row.fireId, cause }),
          ),
        );
    },
    (effect, orgId) =>
      effect.pipe(Effect.mapError((cause) => new KinHandlerError({ orgId, cause }))),
  );
  const drain = Effect.fn("KinHandler.drain")(
    function* (orgId: KinOrgId) {
      const now = yield* Clock.currentTimeMillis;
      for (const kind of kinds) if (kind.stage !== undefined) yield* kind.stage(orgId);
      let remaining = 100;
      let after: KinTriggerFireId | undefined;
      while (remaining > 0) {
        const fires = yield* Inbox.listPendingHandlerRows(sql, orgId, now, remaining, after);
        if (fires.length === 0) break;
        after = fires.at(-1)?.fireId;
        const decoded = yield* Effect.forEach(fires, (row) =>
          decodePending(orgId, row).pipe(
            Effect.map((fire) => [{ row, fire }]),
            Effect.catch(() => fireWarning(row.fireId).pipe(Effect.as([]))),
          ),
        );
        for (const { row, fire } of decoded
          .flat()
          .sort(
            (a, b) =>
              a.row.receivedAt - b.row.receivedAt ||
              Date.parse(a.fire.dueAt) - Date.parse(b.fire.dueAt),
          )) {
          const payload = fire.payload;
          for (const kind of kinds) {
            if (!kind.matches(payload)) continue;
            const attempted = yield* processFire(kind, fire, now, row.attempts).pipe(
              Effect.catch(() => fireWarning(row.fireId).pipe(Effect.as(false))),
            );
            if (attempted === undefined) continue;
            if (attempted) remaining--;
            break;
          }
        }
      }
    },
    (effect, orgId) =>
      effect.pipe(
        Effect.ensuring(sweeps.sweep(orgId, true)),
        Effect.mapError((cause) => new KinHandlerError({ orgId, cause })),
      ),
  );
  yield* ticks.register(
    "kin-handler",
    Effect.gen(function* () {
      const orgs = yield* sql<{
        orgId: string;
      }>`SELECT org_id AS "orgId" FROM kin_orgs ORDER BY org_id`;
      for (const { orgId } of orgs)
        yield* drain(KinOrgId.make(orgId)).pipe(
          Effect.catch((cause) => Effect.logWarning("Kin handler tick failed", { orgId, cause })),
        );
    }).pipe(Effect.catch((cause) => Effect.logWarning("Kin handler scan failed", { cause }))),
  );
  return KinHandler.of({ drain, drainNative });
});

export const layer = Layer.effect(KinHandler, make).pipe(Layer.provide(MemoryCache.layer));
