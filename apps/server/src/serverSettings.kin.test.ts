import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ManagedPolicyDocument,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerSettingsModule from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));

const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect(
    "persists the configured and off background model states, and resets to the host default",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const stored = fs
          .readFileString(config.settingsPath)
          .pipe(Effect.flatMap(decodeServerSettingsJson));
        const background = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "invented-check",
        );
        const withOptions = {
          ...background,
          options: [{ id: "effort", value: "low" }],
        };
        assert.isUndefined((yield* serverSettings.getSettings).kinBackgroundModelSelection);
        yield* serverSettings.updateSettings(
          yield* decodeServerSettingsPatch({
            kinBackgroundModelSelection: withOptions,
          }),
        );
        assert.deepStrictEqual((yield* stored).kinBackgroundModelSelection, withOptions);
        yield* serverSettings.updateSettings(
          yield* decodeServerSettingsPatch({
            kinBackgroundModelSelection: background,
          }),
        );
        assert.deepStrictEqual((yield* stored).kinBackgroundModelSelection, background);
        const off = yield* serverSettings.updateSettings(
          yield* decodeServerSettingsPatch({ kinBackgroundModelSelection: null }),
        );
        assert.isNull(off.kinBackgroundModelSelection);
        assert.isNull((yield* stored).kinBackgroundModelSelection);
        const cleared = yield* serverSettings.updateSettings(
          yield* decodeServerSettingsPatch({ kinBackgroundModelSelection: "default" }),
        );
        assert.isFalse(Object.hasOwn(cleared, "kinBackgroundModelSelection"));
        assert.isFalse(Object.hasOwn(yield* stored, "kinBackgroundModelSelection"));
      }).pipe(Effect.provide(layerServerSettings())),
  );
});
