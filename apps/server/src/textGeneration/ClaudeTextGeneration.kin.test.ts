import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import { processProbeSource } from "../testUtils/processProbe.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";

import * as TextGeneration from "./TextGeneration.ts";
import { isClaudeSignInEnvName, makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string, lifecyclePort?: number) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    return writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source:
        lifecyclePort === undefined
          ? source
          : `process.on("SIGTERM", () => {}); ${processProbeSource(lifecyclePort)}`,
    });
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    lifecyclePort?: number;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    configDir?: string;
    homeDirectory?: string;
    settingsLog?: string;
    envLog?: { path: string; names: ReadonlyArray<string> };
    inheritedEnv?: NodeJS.ProcessEnv;
    claudeConfig?: Partial<ClaudeSettings>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binaryPath = yield* makeFakeClaudeBinary(tempDir, input.lifecyclePort);
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
      T3_FAKE_CLAUDE_SETTINGS_LOG: input.settingsLog,
      T3_FAKE_CLAUDE_ENV_LOG: input.envLog === undefined ? undefined : JSON.stringify(input.envLog),
    };
    const capturedNames = new Set(input.envLog?.names.map((name) => name.toUpperCase()));
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(
          ([name]) => !name.startsWith("T3_FAKE_CLAUDE_") && !capturedNames.has(name.toUpperCase()),
        ),
      ),
      ...input.inheritedEnv,
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      CLAUDE_CONFIG_DIR: input.configDir ?? tempDir,
      HOME: input.homeDirectory ?? tempDir,
      USERPROFILE: input.homeDirectory ?? tempDir,
    };

    const config = decodeClaudeSettings({ binaryPath, ...input.claudeConfig });
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

const syntheticSignInEnv = {
  ANTHROPIC_BASE_URL: "https://gateway.example",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "example-sonnet",
};

const syntheticUserSettings = JSON.stringify({
  apiKeyHelper: "example-user-helper",
  env: { ...syntheticSignInEnv, ANTHROPIC_BAD_TYPE: 1, UNRELATED: "ignore-me" },
  hooks: { SessionStart: [] },
  mcpServers: { example: { command: "example-mcp" } },
  permissions: { allow: ["Read"] },
});

const syntheticSignInSettings = {
  apiKeyHelper: "example-user-helper",
  env: syntheticSignInEnv,
};

const structuredRequest = {
  cwd: process.cwd(),
  prompt: "Synthetic input only.",
  outputSchema: Schema.Struct({ kind: Schema.Literal("other") }),
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  ),
};

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it("requires exact sign-in names or a full prefix", () => {
    const nearMisses = ["ANTHROPIC", "AWS", "CLAUDE_CODE_USE", "HTTPS_PROXY_URL", "https_proxy"];
    expect(nearMisses.filter(isClaudeSignInEnvName)).toEqual([]);
  });

  it.effect.each([
    { label: "missing settings", expected: {} },
    { label: "invalid settings JSON", userSettings: "{invalid", expected: {} },
    { label: "unreadable settings", userSettings: null, expected: {} },
    {
      label: "only user sign-in keys",
      userSettings: syntheticUserSettings,
      expected: syntheticSignInSettings,
    },
    {
      label: "launch-argument overrides per key",
      userSettings: syntheticUserSettings,
      launchArgs: `--settings '${JSON.stringify({
        apiKeyHelper: "example-instance-helper",
        env: {
          ANTHROPIC_BASE_URL: "https://instance.example",
          ANTHROPIC_AUTH_TOKEN: "synthetic-auth-token",
          AWS_REGION: "example-region",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLOUD_ML_REGION: "example-region",
          HTTPS_PROXY: "https://proxy.example",
          HTTP_PROXY: "http://proxy.example",
          NO_PROXY: "localhost",
          NODE_EXTRA_CA_CERTS: "example.pem",
          CLAUDE_CODE_ENTRYPOINT: "ignore-me",
        },
        disableAllHooks: false,
        enabledPlugins: { example: true },
      })}'`,
      expected: {
        apiKeyHelper: "example-instance-helper",
        env: {
          ...syntheticSignInEnv,
          ANTHROPIC_BASE_URL: "https://instance.example",
          ANTHROPIC_AUTH_TOKEN: "synthetic-auth-token",
          AWS_REGION: "example-region",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLOUD_ML_REGION: "example-region",
          HTTPS_PROXY: "https://proxy.example",
          HTTP_PROXY: "http://proxy.example",
          NO_PROXY: "localhost",
          NODE_EXTRA_CA_CERTS: "example.pem",
        },
      },
    },
    {
      label: "an unreadable launch settings file",
      userSettings: syntheticUserSettings,
      launchArgs: "--settings missing-settings.json",
      expected: syntheticSignInSettings,
    },
  ])("reads JSON without tools or a saved session, with $label", (row) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-settings-" });
      const userDir = path.join(tempDir, "config");
      const userSettingsPath = path.join(userDir, "settings.json");
      const settingsLog = path.join(tempDir, "settings-arg.json");
      const envLog = path.join(tempDir, "child-env.json");
      const inheritedEnv = { ANTHROPIC_BASE_URL: "https://inherited.example" };
      const { env: expectedEnv, ...expectedSettings } = row.expected;
      yield* fs.makeDirectory(userDir);
      if (row.userSettings === null) {
        yield* fs.makeDirectory(userSettingsPath);
      } else if (row.userSettings !== undefined) {
        yield* fs.writeFileString(userSettingsPath, row.userSettings);
      }
      yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ result: '{"kind":"other"}' }),
          argsMustContain: "--safe-mode --setting-sources  --disallowedTools mcp__*",
          argsMustNotContain: "--json-schema",
          stdinMustContain: structuredRequest.prompt,
          configDir: userDir,
          homeDirectory: tempDir,
          settingsLog,
          envLog: {
            path: envLog,
            names: [
              "ANTHROPIC_BASE_URL",
              "ANTHROPIC_DEFAULT_SONNET_MODEL",
              "ANTHROPIC_BAD_TYPE",
              "UNRELATED",
              "CLAUDE_CODE_ENTRYPOINT",
              ...Object.keys(expectedEnv ?? {}),
            ],
          },
          inheritedEnv,
          ...(row.launchArgs === undefined ? {} : { claudeConfig: { launchArgs: row.launchArgs } }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateStructuredText!({
              ...structuredRequest,
              cwd: tempDir,
            });
            expect(result).toEqual({ kind: "other" });
          }),
      );
      const settingsArg = yield* fs.readFileString(settingsLog);
      const childEnv = yield* fs.readFileString(envLog);
      expect({ settingsArg, childEnv: JSON.parse(childEnv) }).toEqual({
        settingsArg: JSON.stringify({ ...expectedSettings, disableAllHooks: true }),
        childEnv: { ...inheritedEnv, ...expectedEnv },
      });
    }).pipe(Effect.scoped),
  );

  const signedOut = "Not logged in · Please run /login";
  const errorPrefix = "Claude text generation failed with code 1";
  const longError = `${signedOut}${"x".repeat(160 - signedOut.length)}`;
  it.effect.each([
    {
      label: "CLI error",
      output: { is_error: true, result: signedOut },
      expected: `${errorPrefix}: ${signedOut}`,
    },
    {
      label: "long CLI error",
      output: { is_error: true, result: `${longError} should not be reported` },
      expected: `${errorPrefix}: ${longError}`,
    },
    {
      label: "a successful result on nonzero exit",
      output: { is_error: false, result: '{"kind":"other"}' },
      expected: `${errorPrefix}.`,
    },
    {
      label: "a CLI error echoing a sign-in setting",
      output: { is_error: true, result: "Invalid key: synthetic-credential" },
      launchArgs: `--settings '{"env":{"ANTHROPIC_API_KEY":"synthetic-credential"}}'`,
      expected: `${errorPrefix}.`,
    },
  ])("reports only safe CLI diagnostics for tool-free generation: $label", (row) =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify(row.output),
        stderr: "Ignored stderr",
        exitCode: 1,
        ...(row.launchArgs === undefined ? {} : { claudeConfig: { launchArgs: row.launchArgs } }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateStructuredText!(structuredRequest),
          );
          expect(error.detail).toBe(row.expected);
        }),
    ),
  );

  it.effect("does not expose process arguments in a tool-free spawn error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-missing-" });
      yield* withFakeClaudeEnv(
        {
          output: "",
          claudeConfig: {
            binaryPath: path.join(tempDir, "missing-claude"),
            launchArgs: `--settings '{"env":{"ANTHROPIC_API_KEY":"synthetic-credential"}}'`,
          },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(
              textGeneration.generateStructuredText!(structuredRequest),
            );
            expect(error.detail).toContain("Claude");
            expect(error.cause).toBeUndefined();
          }),
      );
    }).pipe(Effect.scoped),
  );
});
