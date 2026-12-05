import {
  ClientServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it, describe } from "vite-plus/test";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

it("copies outside wakes by default, and only the host's own file turns that off", () => {
  expect(DEFAULT_SERVER_SETTINGS).toMatchObject({
    kinSessionFork: true,
    kinForkShortCache: false,
  });
  expect(decodeServerSettings({}).kinSessionFork).toBe(true);
  const hostOff = decodeServerSettings({ kinSessionFork: false });
  expect(hostOff.kinSessionFork).toBe(false);
  // A client patch can neither turn the default off nor turn a host's off back on.
  for (const current of [DEFAULT_SERVER_SETTINGS, hostOff]) {
    const patch = decodeClientServerSettingsPatch({ kinSessionFork: !current.kinSessionFork });
    expect(applyServerSettingsPatch(current, patch).kinSessionFork).toBe(current.kinSessionFork);
  }
});

it("keeps the host's copy switches out of every settings patch a client can send", () => {
  const sent = { kinSessionFork: false, kinForkShortCache: true, kinSessionCarry: false };
  for (const decode of [decodeServerSettingsPatch, decodeClientServerSettingsPatch]) {
    const patch = decode(sent);
    expect(Object.keys(patch)).toEqual(["kinSessionCarry"]);
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      kinSessionFork: true,
      kinForkShortCache: false,
    };
    expect(applyServerSettingsPatch(current, patch)).toMatchObject({
      kinSessionFork: true,
      kinForkShortCache: false,
      kinSessionCarry: false,
    });
  }
});

describe("serverSettings helpers", () => {
  it("leaves the host's upkeep setting unchanged when clients patch settings", () => {
    for (const on of [true, false]) {
      const current = { ...DEFAULT_SERVER_SETTINGS, kinSessionUpkeep: on };
      const patch = decodeServerSettingsPatch({ kinSessionUpkeep: !on, kinSessionCarry: false });
      expect(applyServerSettingsPatch(current, patch)).toMatchObject({
        kinSessionUpkeep: on,
        kinSessionCarry: false,
      });
    }
  });
});

describe("synchronized model preferences", () => {
  const provider = ProviderInstanceId.make("codex_work");
  const legacy = {
    favorites: [{ provider, model: "sol" }],
    providerModelPreferences: { [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] } },
  };

  it("preserves the first refusal time until a model is unhidden", () => {
    const otherProvider = ProviderInstanceId.make("claude_work");
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      providerModelPreferences: {
        ...legacy.providerModelPreferences,
        [otherProvider]: { hiddenModels: ["opus"], modelOrder: ["sonnet", "opus"] },
      },
    });
    const mobile = applyServerSettingsPatch(initial, {
      setModelsHidden: [{ provider, model: "luna", hidden: true }],
    });
    const web = applyServerSettingsPatch(mobile, {
      setModelsHidden: [
        { provider, model: "astra", hidden: false },
        { provider, model: "sol", hidden: true },
      ],
      setProviderModelOrder: { provider, modelOrder: ["sol", "luna", "astra"] },
    });

    // A model hidden because the provider refused it keeps when; the same un-hide clears both.
    const refused = applyServerSettingsPatch(web, {
      setModelsHidden: [{ provider, model: "astra", hidden: true, refusedAt: 1_700 }],
    });
    expect(refused.providerModelPreferences?.[provider]).toEqual({
      hiddenModels: ["luna", "sol", "astra"],
      modelOrder: ["sol", "luna", "astra"],
      refusedAt: { astra: 1_700 },
    });
    expect(
      applyServerSettingsPatch(refused, {
        setModelsHidden: [
          { provider, model: "luna", hidden: false },
          { provider, model: "astra", hidden: true, refusedAt: 1_800 },
          { provider, model: "sol", hidden: true, refusedAt: 1_800 },
        ],
      }).providerModelPreferences?.[provider]?.refusedAt,
    ).toEqual({ astra: 1_700 });
    expect(
      applyServerSettingsPatch(refused, {
        setModelsHidden: [{ provider, model: "astra", hidden: false }],
      }).providerModelPreferences?.[provider],
    ).toEqual({ hiddenModels: ["luna", "sol"], modelOrder: ["sol", "luna", "astra"] });
  });
});
