import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fillKinRules, isKinCase, kinJudgedCall } from "./kin.ts";
import type * as Runner from "./run.ts";

export const rubricTurn = (
  testCase: Runner.McpToolUseCase,
  sample: Runner.SampleRun,
  valueText: (value: unknown) => string,
) => ({
  text: sample.deliveredText ?? sample.text,
  calls: sample.calls.map((call) =>
    isKinCase(testCase)
      ? kinJudgedCall(call)
      : `${call.tool} ${valueText(call.input).slice(0, 600)}`,
  ),
});

/**
 * A judgement no regex can make, such as "does this read like the character", asked of a judge
 * model as yes/no questions about the turn's visible reply and the calls it made.
 */
export const Rubric = Schema.Struct({
  /** Each a question whose right answer is yes for a passing reply. */
  checks: Schema.Array(Schema.String),
  /** What the judge needs beside the reply, such as the character the agent was given. */
  context: Schema.optional(Schema.String),
});
export type Rubric = typeof Rubric.Type;

const JUDGE_PROMPT =
  'You grade one reply an AI colleague wrote in a company chat app. Answer each question about the reply strictly: yes only when the reply clearly meets it. Judge the words a person would read, plus the tool calls listed (a card the agent put in the chat counts as its message: a question card from kin_ask, a draft card from doc_create, a payment or approval card; the fields of a record it created or changed, such as a task\'s notes or a client\'s details, are not said to the reader and never count as the reply). Keep each why to one sentence. Answer with JSON only, one verdict per question in order: {"verdicts": [{"answer": true, "why": "..."}]}';

export const rubricRequest = (
  model: string,
  rubric: Rubric,
  turn: { readonly text: string; readonly calls: ReadonlyArray<string> },
) => ({
  model,
  max_tokens: 2_000,
  system: JUDGE_PROMPT,
  messages: [
    {
      role: "user",
      content: [
        ...(rubric.context === undefined ? [] : [`Context:\n${fillKinRules(rubric.context)}`]),
        `The reply:\n<reply>\n${turn.text}\n</reply>`,
        `Tool calls it made:\n${turn.calls.length === 0 ? "(none)" : turn.calls.join("\n")}`,
        `Questions, in order:\n${rubric.checks.map((check, index) => `${index + 1}. ${check}`).join("\n")}`,
      ]
        .join("\n\n")
        .split("\n\n")
        .map((part) => ({ type: "text", text: part })),
    },
  ],
});

const decodeVerdicts = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      verdicts: Schema.Array(Schema.Struct({ answer: Schema.Boolean, why: Schema.String })),
    }),
  ),
);

/** One check per question; a missing or unreadable verdict fails that question. */
export const rubricChecks = (
  rubric: Rubric,
  content: ReadonlyArray<{ readonly type: string; readonly text?: string | undefined }>,
) => {
  const text = content
    .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
    .join("");
  const verdicts = decodeVerdicts(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return rubric.checks.map((check, index) => {
    const verdict = verdicts._tag === "Some" ? verdicts.value.verdicts[index] : undefined;
    return {
      check: `rubric ${check}`,
      pass: verdict?.answer === true,
      ...(verdict === undefined ? {} : { why: verdict.why }),
    };
  });
};

/** The rubric's checks, answered by the shell model about the turn's visible reply and calls. */
export const rubricJudge = ({
  addUsage,
  callModel,
  isPricedModel,
  valueText,
}: Pick<typeof Runner, "addUsage" | "callModel" | "isPricedModel" | "valueText">) =>
  Effect.fn("evaluateMcpToolUse.rubric")(function* (
    testCase: Runner.McpToolUseCase,
    sample: Runner.SampleRun,
    config: Runner.RunConfig,
    usage: Runner.Usage,
  ) {
    const { rubric } = testCase.expect;
    if (rubric === undefined) return [];
    if (sample.stopReason === "failed_early")
      return rubric.checks.map((question) => ({
        check: `rubric ${question}`,
        pass: false,
        why: "not judged: the turn was cut off at a forbidden call",
      }));
    if (!isPricedModel(config.shellModel))
      return yield* Effect.die(new Error("A rubric needs a Claude shell model."));
    const response = yield* callModel(
      config.apiKey,
      rubricRequest(config.shellModel, rubric, rubricTurn(testCase, sample, valueText)),
      config.apiKey ? undefined : (config.anthropic ?? config.proxy),
    );
    addUsage(usage, response.usage);
    return rubricChecks(rubric, response.content);
  });
