import type { ModelSelection } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as TextGeneration from "../../textGeneration/TextGeneration.ts";

class SmallModelUnavailable extends Schema.TaggedError<SmallModelUnavailable>()(
  "SmallModelUnavailable",
  { generationDetail: Schema.optionalKey(Schema.String) },
) {}

class SmallModelUnparsable extends Schema.TaggedError<SmallModelUnparsable>()(
  "SmallModelUnparsable",
  {},
) {}

export const smallModelPrompt = (instruction: string, label: string, json: string) =>
  `${instruction}\n\n${label} (JSON data):\n${json}`;

export const makeSmallModel = Effect.gen(function* () {
  const generation = yield* TextGeneration.TextGeneration;
  const fs = yield* FileSystem.FileSystem;

  return Effect.fn("KinSmallModel.ask")(function* <S extends Schema.Decoder<unknown>, E>(input: {
    readonly instruction: string;
    readonly label: string;
    readonly data: Effect.Effect<string, Schema.SchemaError>;
    readonly schema: S;
    readonly modelSelection: Effect.Effect<ModelSelection, E>;
    readonly directoryPrefix: string;
  }) {
    if (generation.generateStructuredText === undefined) return yield* new SmallModelUnavailable();
    const modelSelection = yield* input.modelSelection.pipe(
      Effect.mapError(() => new SmallModelUnavailable()),
    );
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: input.directoryPrefix })
      .pipe(Effect.mapError(() => new SmallModelUnavailable()));
    const json = yield* input.data.pipe(Effect.mapError(() => new SmallModelUnavailable()));
    return yield* generation
      .generateStructuredText({
        cwd,
        prompt: smallModelPrompt(input.instruction, input.label, json),
        outputSchema: input.schema,
        modelSelection,
      })
      .pipe(
        Effect.withTracerEnabled(false),
        Effect.mapError((error) =>
          Schema.isSchemaError(error.cause)
            ? new SmallModelUnparsable()
            : new SmallModelUnavailable({ generationDetail: error.detail }),
        ),
      );
  }, Effect.scoped);
});
