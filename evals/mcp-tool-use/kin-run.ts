import * as Effect from "effect/Effect";
import { ASSUMED_SHAPE, caseProblems, estimate, estimateTable } from "./estimate.ts";
import { kinCaseProblems } from "./kin-checks.ts";
import { kinSeatOf } from "./kin-seat.ts";
import type { KinLayout } from "./kin-session-wire.ts";
import type { Check } from "./margin.ts";
// These runner bindings are only read when its CLI calls the hook.
import * as Runner from "./run.ts";

// OpenAI's standard API prices (developers.openai.com/api/docs/pricing, November 2026); output
// includes reasoning. GPT runs bill a ChatGPT sign-in instead: this is what the API would charge.
const codexApiPrices = {
  "gpt-6.1-sol": { input: 2, output: 10, cacheWrite: 0, cacheRead: 0.1 },
  "gpt-6-astra": { input: 10, output: 50, cacheWrite: 0, cacheRead: 1 },
};
export const pricesFor = (model: string) =>
  Object.hasOwn(codexApiPrices, model)
    ? codexApiPrices[model as keyof typeof codexApiPrices]
    : Runner.PRICES[model as keyof typeof Runner.PRICES];

export const gradeReply = (
  testCase: Runner.McpToolUseCase,
  run: Runner.SampleRun,
  rubric: ReadonlyArray<Check>,
  expect = testCase.expect,
) => [
  ...Runner.gradeSample(expect, run, Runner.pastedText(testCase), Runner.worldFilePaths(testCase)),
  ...rubric,
];

type Cases = ReadonlyArray<Runner.McpToolUseCase>;

/** The first request of a sample, as the dry run prints it. */
export const firstRequest = (
  baseFor: (testCase: Runner.McpToolUseCase) => Runner.Base,
  effortFor: (testCase: Runner.McpToolUseCase) => string,
  layout: KinLayout,
) =>
  Effect.fnUntraced(function* (testCase: Runner.McpToolUseCase) {
    const sample = yield* Runner.prepareDrySample(testCase, baseFor(testCase));
    const { messages, body } = Runner.firstRequestBody(sample, effortFor(testCase), layout);
    const prefixTools = "tools" in body ? body.tools : sample.tools;
    return { sample, messages, body, prefixTools, encoded: yield* Runner.encodeJson(body) };
  });

type FirstRequest = ReturnType<typeof firstRequest>;

export const dryRun = Effect.fnUntraced(function* (
  flags: Runner.RunFlags,
  selected: Cases,
  firstRequest: FirstRequest,
  forGrading: (testCase: Runner.McpToolUseCase) => Runner.McpToolUseCase,
) {
  // One JSON line per case. Without --case this also checks that every case builds, and fails on
  // a regex that doesn't compile, a tool the agent lacks or a placeholder left unfilled.
  const problems: Array<string> = [];
  const sizes: Array<{ prefixChars: number; messageChars: number }> = [];
  const dryCases =
    flags.estimate && flags["kin-layout"] === "session"
      ? selected.filter((testCase) => testCase.setup.carry !== undefined)
      : selected;
  for (const testCase of dryCases) {
    const { sample, messages, body, prefixTools, encoded } = yield* firstRequest(testCase);
    const tools = new Set(
      [...sample.tools, ...sample.base.deferred].map((tool) => Runner.normalizeToolName(tool.name)),
    );
    const unfilled = [...new Set(encoded.match(/\{\{[A-Z_]+\}\}/g) ?? [])].map(
      (placeholder) => `placeholder left unfilled: ${placeholder}`,
    );
    // Codex lists its tools differently; only Claude requests are checked for tool names.
    // The explicit send mock precedes its server tool.
    const gradingTools =
      testCase.setup.world?.kinLead && kinSeatOf(testCase) === undefined
        ? new Set([...tools, "kin_send"])
        : tools;
    const found = [
      ...(sample.base.codex ? [] : caseProblems(forGrading(testCase), gradingTools)),
      ...unfilled,
      ...kinCaseProblems(testCase, tools),
    ];
    problems.push(...found.map((problem) => `${testCase.id}: ${problem}`));
    sizes.push({
      prefixChars: (yield* Runner.encodeJson([
        "system" in body ? body.system : sample.base.system,
        prefixTools,
      ])).length,
      messageChars: (yield* Runner.encodeJson("messages" in body ? body.messages : messages))
        .length,
    });
    if (!flags.estimate) process.stdout.write(`${encoded}\n`);
  }
  if (problems.length > 0)
    return yield* Effect.die(new Error(`Malformed cases:\n${problems.join("\n")}`));
  if (flags.estimate) {
    const options = {
      samples: flags.samples ?? 3,
      concurrency: flags.concurrency,
      shape: ASSUMED_SHAPE,
    };
    const rows = (["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const).map(
      (model) => estimate(model, Runner.PRICES[model], sizes, options),
    );
    process.stdout.write(`${estimateTable(rows, ASSUMED_SHAPE)}\n`);
  }
});
