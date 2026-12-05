import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  TextGenerationError,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

const PREFLIGHT_PRIMARY_STATES = [
  "tool-free read falls back to Claude",
  "tool-free read unavailable on every instance",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const defaultSelection = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");

    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const outputSchema = Schema.Struct({ kind: Schema.Literal("other") });
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: { getSnapshot: Effect.succeed(snapshot) } as ProviderInstance["snapshot"],
        orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
        textGeneration: TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("unused"),
          generatePrContent: () => Effect.die("unused"),
          generateBranchName: () => Effect.die("unused"),
          generateReviewGuide: () => Effect.die("unused"),
          generateTranscriptionPostProcessing: () => Effect.die("unused"),
          generateThreadTitle: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return { title: "Generated title" };
            }),
          ...(primaryState === "tool-free read falls back to Claude" && instanceId === fallback
            ? {
                generateStructuredText: TextGenerationOperations.fromRunner(
                  "TestClaude",
                  (request) =>
                    Effect.gen(function* () {
                      calls.push(request.modelSelection);
                      return yield* TextGenerationOperations.decodeJsonReply(
                        request,
                        "TestClaude",
                        '{"kind":"other"}',
                      );
                    }),
                  { toolFree: true },
                ).generateStructuredText!,
              }
            : {}),
        }),
      };
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed(instances),
            getInstance: (id) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === id)),
          }),
          ServerSettings.layerTest({
            providerInstances: {
              [fallback]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { customModels: [threadDefault.model] },
              },
            },
            defaultModelSelection: threadDefault,
          }),
          Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.die("unused"),
          }),
          ProviderInstallationGate.layer,
        ),
      ),
    );

    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "text-generation-preflight-" });
    const generated = yield* service.generateStructuredText!({
      cwd,
      prompt: "Synthetic input only.",
      outputSchema,
      modelSelection: defaultSelection,
    }).pipe(Effect.exit);
    if (primaryState === "tool-free read falls back to Claude") {
      expect(generated).toEqual(Exit.succeed({ kind: "other" }));
      expect(calls).toEqual([threadDefault]);
    } else {
      const failure = Option.getOrUndefined(Exit.findErrorOption(generated));
      expect(failure).toBeInstanceOf(TextGenerationError);
      expect(failure).toMatchObject({
        operation: "generateStructuredText",
        detail: "The selected provider cannot generate text without tools and session persistence.",
      });
      expect(calls).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
