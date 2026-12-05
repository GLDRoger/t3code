import {
  KIN_COMPANY_SETTINGS,
  KIN_COMPANY_SETTINGS_DEFAULTS,
  KinChatError,
  KinCompanySettingsValues,
  type KinCompanySettingsRead,
  type KinCompanySettingsSetInput,
  type KinOrgId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { PersistenceSqlError } from "../../persistence/Errors.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { REFUSAL_WORDS } from "../refusalWords.ts";

const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject));
const decodeValues = Schema.decodeUnknownEffect(KinCompanySettingsValues);
const encodeDocument = Schema.encodeEffect(
  Schema.fromJsonString(Schema.StructWithRest(KinCompanySettingsValues, [Schema.JsonObject])),
);
const notAllowed = new KinChatError({ reason: "not_allowed", message: REFUSAL_WORDS.ownerOnly });
const invalid = new KinChatError({
  reason: "invalid_state",
  message: "Invalid company settings.",
});

export class KinCompanySettings extends Context.Service<
  KinCompanySettings,
  {
    readonly get: (orgId: KinOrgId) => Effect.Effect<KinCompanySettingsRead, SqlError>;
    readonly scheduledRunCap: (
      person: PersonIdentity,
    ) => Effect.Effect<number, PersistenceSqlError | SqlError>;
    readonly view: (
      people: ReadonlyArray<PersonIdentity>,
      orgId: KinOrgId,
    ) => Effect.Effect<KinCompanySettingsRead, KinChatError | PersistenceSqlError | SqlError>;
    readonly set: (
      people: ReadonlyArray<PersonIdentity>,
      input: KinCompanySettingsSetInput,
    ) => Effect.Effect<KinCompanySettingsRead, KinChatError | PersistenceSqlError | SqlError>;
  }
>()("t3/kin/companySettings/KinCompanySettings") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read = Effect.fn("KinCompanySettings.read")(function* (orgId: KinOrgId) {
    const [row] = yield* sql<{ json: string; rev: number }>`
      SELECT settings_json AS json, rev FROM kin_company_settings WHERE org_id = ${orgId}`;
    let document: Schema.JsonObject = {};
    let values: typeof KinCompanySettingsValues.Type = KIN_COMPANY_SETTINGS_DEFAULTS;
    if (row !== undefined) {
      yield* Effect.gen(function* () {
        document = yield* decodeDocument(row.json);
        values = yield* decodeValues(document);
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Kin company settings are unreadable. Using defaults."),
        ),
      );
    }
    return { current: { orgId, rev: row?.rev ?? 0, values }, document };
  });

  const get = Effect.fn("KinCompanySettings.get")(function* (orgId: KinOrgId) {
    return (yield* read(orgId)).current;
  });

  const requireOwner = Effect.fn("KinCompanySettings.requireOwner")(function* (
    people: ReadonlyArray<PersonIdentity>,
    orgId: KinOrgId,
  ) {
    const person = people.find((candidate) => candidate.orgId === orgId);
    if (
      person === undefined ||
      !(yield* ownerLevel(orgId, person.personId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ))
    )
      return yield* notAllowed;
  });

  return KinCompanySettings.of({
    get,
    scheduledRunCap: Effect.fn("KinCompanySettings.scheduledRunCap")(function* ({
      orgId,
      personId,
    }: PersonIdentity) {
      const isOwner = yield* ownerLevel(orgId, personId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const { values } = yield* get(orgId);
      const key = isOwner ? "scheduledRunOwnerDailyCap" : "scheduledRunMemberDailyCap";
      return values[key] ?? KIN_COMPANY_SETTINGS[key].default;
    }),
    view: Effect.fn("KinCompanySettings.view")(function* (
      people: ReadonlyArray<PersonIdentity>,
      orgId: KinOrgId,
    ) {
      yield* requireOwner(people, orgId);
      return yield* get(orgId);
    }),
    set: Effect.fn("KinCompanySettings.set")(
      function* (people: ReadonlyArray<PersonIdentity>, input: KinCompanySettingsSetInput) {
        const { orgId, key, value, rev } = input;
        yield* requireOwner(people, orgId);
        const { current, document } = yield* read(orgId);
        if (rev !== current.rev)
          return yield* new KinChatError({
            reason: "conflict",
            message: "The company settings changed since you read them. Read them again and retry.",
          });
        const values = { ...current.values, [key]: value };
        const json = yield* encodeDocument({ ...document, ...values }).pipe(
          Effect.mapError(() => invalid),
        );
        const nextRev = rev + 1;
        yield* sql`INSERT INTO kin_company_settings (org_id, settings_json, rev)
          VALUES (${orgId}, ${json}, ${nextRev})
          ON CONFLICT (org_id) DO UPDATE SET settings_json = excluded.settings_json, rev = excluded.rev`;
        yield* (yield* KinRefreshObserver).touch(orgId, "company");
        return { orgId, rev: nextRev, values };
      },
      (effect) => sql.withTransaction(effect),
    ),
  });
});

export const layer = Layer.effect(KinCompanySettings, make);
