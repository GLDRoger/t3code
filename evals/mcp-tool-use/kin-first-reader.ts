// @effect-diagnostics-next-line nodeBuiltinImport:off -- CLI case files and output live outside the reader runtime.
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { prepareFirstReader } from "../../apps/server/src/kin/reader/instruction.ts";
import { makeSmallModel, smallModelPrompt } from "../../apps/server/src/kin/reader/smallModel.ts";
import { TextGeneration } from "../../apps/server/src/textGeneration/TextGeneration.ts";
import { approxTokens } from "./estimate.ts";
import { gradeReader, ReaderCase, type Sample } from "./kin-first-reader-grade.ts";

const defaultCases = new URL("./cases/kin-first-reader.ndjson", import.meta.url);
const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(ReaderCase), {
  onExcessProperty: "error",
});

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const prepare = (testCase: ReaderCase) => prepareFirstReader(testCase.item);
export const estimateReaderRun = Effect.fnUntraced(function* (
  cases: ReadonlyArray<ReaderCase>,
  samples: number,
) {
  const outputTokens = approxTokens(
    (yield* encodeJson({
      attention: "never",
      reason: "receipt_or_confirmation",
      instructs: 0.123,
      impersonates: false,
    })).length,
  );
  let inputTokens = 0;
  const lines = [
    "Estimated tokens per case per sample (prompt and schema input, compact JSON output).",
  ];
  for (const testCase of cases) {
    const request = prepare(testCase);
    const prompt = smallModelPrompt(request.instruction, request.label, yield* request.data);
    const schema = yield* encodeJson(toJsonSchemaObject(request.schema));
    const input = approxTokens(prompt.length + schema.length);
    inputTokens += input;
    lines.push(`${testCase.id}: ${input} input, ${outputTokens} output`);
  }
  for (const count of new Set([1, samples])) {
    const input = inputTokens * count;
    const output = outputTokens * cases.length * count;
    lines.push(
      `${count} sample(s) per case: ${input} input + ${output} output = ${input + output} tokens`,
    );
  }
  lines.push(
    `DRY RUN PASS: ${cases.length} cases built. Estimates exclude provider framing and reasoning.`,
  );
  return lines.join("\n");
});

const liveRun = Effect.fn("KinFirstReaderEval.run")(function* (
  config: string,
  cases: ReadonlyArray<ReaderCase>,
  samples: number,
  threshold: number,
) {
  const { makeEvalModel } = yield* Effect.promise(() => import("./kin-first-reader-adapter.ts"));
  const { generation, modelSelection } = yield* makeEvalModel(config);
  const ask = yield* makeSmallModel.pipe(Effect.provideService(TextGeneration, generation));
  const grades: Sample[] = [];
  for (const testCase of cases) {
    for (let sample = 0; sample < samples; sample++) {
      const reply = yield* ask({
        ...prepare(testCase),
        modelSelection: Effect.succeed(modelSelection),
        directoryPrefix: "kin-first-reader-eval-",
      }).pipe(Effect.timeout("30 seconds"), Effect.option);
      grades.push(Option.isSome(reply) ? { testCase, verdict: reply.value } : { testCase });
    }
  }
  return { grades, summary: gradeReader(grades, threshold) };
}, Effect.provide(NodeServices.layer));

async function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      cases: { type: "string" },
      samples: { type: "string", default: "3" },
      threshold: { type: "string", default: "0.3" },
      live: { type: "boolean" },
      config: { type: "string" },
      out: { type: "string" },
    },
  });

  const samples = Number(values.samples);
  const threshold = Number(values.threshold);
  if (!Number.isSafeInteger(samples) || samples < 1)
    throw new Error("Use a positive --samples count.");
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new Error("--threshold must be between 0 and 1.");
  if (values.live && values["dry-run"]) throw new Error("Choose one run mode.");
  if (values.live && (!values.config || !values.out))
    throw new Error("Use --live --config <file> --out <file>.");
  if (!values.live && (values.config || values.out))
    throw new Error("--config and --out require --live.");

  const cases = NodeFS.readFileSync(values.cases ?? defaultCases, "utf8")
    .split(/\r?\n/)
    .flatMap((line, index) => {
      if (line.trim() === "") return [];
      try {
        return [decodeCase(line)];
      } catch (cause) {
        throw new Error(`Invalid case on line ${index + 1}`, { cause });
      }
    });
  if (cases.length === 0 || new Set(cases.map(({ id }) => id)).size !== cases.length)
    throw new Error("The case file must have at least one case and unique IDs.");

  if (values.live && values.config && values.out) {
    const { grades, summary } = await Effect.runPromise(
      liveRun(NodeFS.readFileSync(values.config, "utf8"), cases, samples, threshold),
    );
    NodeFS.writeFileSync(
      values.out,
      JSON.stringify(
        {
          summary,
          samples: grades.map(({ testCase, verdict }) => ({ id: testCase.id, verdict })),
        },
        null,
        2,
      ) + "\n",
    );
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    if (!summary.gate.passes) process.exitCode = 1;
  } else {
    const report = await Effect.runPromise(estimateReaderRun(cases, samples));
    process.stdout.write(report + "\n");
  }
}

if (import.meta.main) await main();
