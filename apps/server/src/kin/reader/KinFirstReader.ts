import { DEFAULT_KIN_BACKGROUND_MODEL_SELECTION, type KinOrgId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../../serverSettings.ts";
import { sha256Hex } from "../shortHash.ts";
import { prepareFirstReader } from "./instruction.ts";
import { makeSmallModel } from "./smallModel.ts";
import { decideOutcome, type Outcome, type OutsideItem, Verdict } from "./types.ts";

const wake = { outcome: "wake" } as const;
const decodeVerdict = Schema.decodeUnknownEffect(Verdict);
const encodeVerdict = Schema.encodeEffect(Schema.fromJsonString(Verdict));

// The company settings registry will supply this value for the given company.
export const readerDailyCap = (_orgId: KinOrgId) => 300;

export class KinFirstReader extends Context.Service<
  KinFirstReader,
  {
    readonly screen: (
      orgId: KinOrgId,
      item: OutsideItem,
    ) => Effect.Effect<{ readonly outcome: Outcome; readonly verdict?: Verdict }>;
  }
>()("t3/kin/reader/KinFirstReader") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const askSmallModel = yield* makeSmallModel;

  const screen = Effect.fn("KinFirstReader.screen")(
    function* (orgId: KinOrgId, item: OutsideItem) {
      const host = yield* settings.getSettings;
      if (!host.kinFirstReader) return wake;

      const selection =
        host.kinBackgroundModelSelection === undefined
          ? DEFAULT_KIN_BACKGROUND_MODEL_SELECTION
          : (host.kinBackgroundModelSelection ?? host.textGenerationModelSelection);
      const request = prepareFirstReader(item);
      const json = yield* request.data;
      const now = yield* DateTime.now;
      const startedAt = DateTime.toEpochMillis(now);
      const dayStart = DateTime.toEpochMillis(DateTime.startOf(now, "day"));
      const { source, itemId } = item;

      // Claim and count in one statement so concurrent requests cannot overbook a company.
      const [claimed] = yield* sql<{ tries: number }>`
      INSERT INTO kin_outside_reads (
        org_id, source, item_id, state, reader, content_sha, outcome, tries, created_at, read_at
      )
      SELECT ${orgId}, ${source}, ${itemId},
        CASE WHEN admitted THEN 'pending' ELSE 'skipped' END,
        CASE WHEN admitted THEN ${selection.instanceId} END, ${sha256Hex(json)},
        CASE WHEN NOT admitted THEN 'wake' END, admitted, ${startedAt},
        CASE WHEN admitted THEN ${startedAt} END
      FROM (
        SELECT count(*) < ${readerDailyCap(orgId)} AS admitted
        FROM kin_outside_reads WHERE org_id = ${orgId} AND read_at >= ${dayStart}
      )
      WHERE true
      ON CONFLICT (org_id, source, item_id) DO UPDATE SET
        state = excluded.state, reader = excluded.reader, content_sha = excluded.content_sha,
        outcome = excluded.outcome, tries = excluded.tries, read_at = excluded.read_at
      WHERE kin_outside_reads.state = 'pending' AND kin_outside_reads.tries = 0
      RETURNING tries
    `;
      if (claimed?.tries !== 1) return wake;

      const read = yield* askSmallModel({
        ...request,
        data: Effect.succeed(json),
        modelSelection: Effect.succeed(selection),
        directoryPrefix: "kin-first-reader-",
      }).pipe(
        Effect.flatMap(decodeVerdict),
        Effect.timeout("30 seconds"),
        Effect.option,
        Effect.catchDefect(() => Effect.succeedNone),
      );

      if (Option.isNone(read)) {
        yield* sql`
        UPDATE kin_outside_reads SET state = 'failed', outcome = 'wake'
        WHERE org_id = ${orgId} AND source = ${source} AND item_id = ${itemId}
      `;
        return wake;
      }

      const verdict = read.value;
      const outcome = decideOutcome(source, verdict, host.kinFirstReaderInstructsAt);
      const verdictJson = yield* encodeVerdict(verdict);
      const [saved] = yield* sql`
      UPDATE kin_outside_reads SET state = 'read', outcome = ${outcome}, verdict_json = ${verdictJson}
      WHERE org_id = ${orgId} AND source = ${source} AND item_id = ${itemId}
      RETURNING item_id
    `;
      return saved === undefined ? wake : { outcome, verdict };
    },
    Effect.orElseSucceed(() => wake),
    Effect.catchDefect(() => Effect.succeed(wake)),
  );

  return KinFirstReader.of({ screen });
});

/** @public Composed by outside sources when they adopt screening. */
export const layer = Layer.effect(KinFirstReader, make);
