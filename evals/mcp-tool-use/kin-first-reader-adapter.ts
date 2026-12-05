import {
  ClaudeSettings,
  ModelSelection,
  TextGenerationError,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { TEXT_GENERATOR_DRIVERS } from "../../apps/server/src/textGeneration/textGeneratorDrivers.ts";

const modelConfig = Schema.Struct({
  modelSelection: ModelSelection,
  backend: Schema.Union([
    Schema.Struct({ type: Schema.Literal("cli"), settings: ClaudeSettings }),
    Schema.Struct({
      type: Schema.Literal("text-api"),
      kind: TextGeneratorConfig.fields.kind,
      baseUrl: TextGeneratorConfig.fields.baseUrl,
    }),
  ]),
});
const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(modelConfig), {
  onExcessProperty: "error",
});

export const makeEvalModel = Effect.fn("KinFirstReaderEval.makeModel")(function* (json: string) {
  const { backend, modelSelection } = decodeConfig(json);
  if (backend.type === "cli") {
    const generation = yield* makeClaudeTextGeneration(backend.settings).pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kin-reader-eval-" })),
    );
    return { generation, modelSelection };
  }

  const apiKey = yield* Config.Redacted("KIN_FIRST_READER_EVAL_API_KEY");
  const connection = {
    baseUrl: backend.baseUrl,
    apiKey: Redacted.value(apiKey),
    label: "Reader eval text API",
  };
  const run: TextGenerationOperations.Runner = (request) =>
    TEXT_GENERATOR_DRIVERS[backend.kind]
      .generate(connection, request.modelSelection.model, request.prompt)
      .pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.mapError(
          () =>
            new TextGenerationError({
              operation: request.operation,
              detail: "The text API call failed.",
            }),
        ),
        Effect.flatMap((text) =>
          TextGenerationOperations.decodeJsonReply(request, connection.label, text),
        ),
      );
  return {
    modelSelection,
    generation: TextGenerationOperations.fromRunner(connection.label, run, { toolFree: true }),
  };
});
