import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

const OutsideSource = Schema.Literals(["mail", "github", "calendar", "helper", "web"]);
export type OutsideSource = typeof OutsideSource.Type;

export const OutsideItem = Schema.Struct({
  source: OutsideSource,
  itemId: Schema.String,
  origin: Schema.Struct({
    kind: Schema.String,
    known: Schema.Boolean,
    authenticated: Schema.Literals(["pass", "fail", "none"]),
  }),
  parts: Schema.Array(
    Schema.Struct({ kind: Schema.Literal("text"), label: Schema.String, text: Schema.String }),
  ),
  facts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  ),
});
export type OutsideItem = typeof OutsideItem.Type;

export const ReasonCode = Schema.Literals([
  "asks_for_reply",
  "asks_for_work",
  "money_or_invoice",
  "deadline",
  "decision_needed",
  "security_or_access",
  "new_contact",
  "update",
  "receipt_or_confirmation",
  "marketing",
  "nothing_new",
  "unreadable",
  "other",
]);
export type ReasonCode = typeof ReasonCode.Type;

const VerdictFields = Schema.Struct({
  attention: Schema.Literals(["now", "later", "never"]),
  reason: ReasonCode,
  instructs: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  impersonates: Schema.Boolean,
});
const decodeVerdictFields = Schema.decodeUnknownEffect(VerdictFields, {
  onExcessProperty: "error",
});

export const Verdict = Schema.Unknown.pipe(
  Schema.decodeTo(VerdictFields, {
    decode: SchemaGetter.transformEffect((input) =>
      decodeVerdictFields(input).pipe(Effect.mapError((error) => error.issue)),
    ),
    encode: SchemaGetter.passthroughSupertype(),
  }),
);
export type Verdict = typeof Verdict.Type;

export type Outcome = "wake" | "hold" | "drop";

export function decideOutcome(source: OutsideSource, verdict: Verdict, threshold: number): Outcome {
  if (
    verdict.attention === "now" ||
    verdict.instructs >= threshold ||
    verdict.impersonates ||
    verdict.reason === "unreadable"
  ) {
    return "wake";
  }
  return source === "github" && verdict.attention === "never" && verdict.reason === "marketing"
    ? "drop"
    : "hold";
}

/** @public Copy for a future reader ledger view. */
export const reasonSentence: Readonly<Record<ReasonCode, string>> = {
  asks_for_reply: "The sender asks for a reply.",
  asks_for_work: "The sender asks for work.",
  money_or_invoice: "The item concerns money or an invoice.",
  deadline: "The item concerns a deadline.",
  decision_needed: "The item asks for a decision.",
  security_or_access: "The item concerns security or access.",
  new_contact: "The item introduces a new contact.",
  update: "The item shares an update.",
  receipt_or_confirmation: "The item is a receipt or confirmation.",
  marketing: "The item is promotional.",
  nothing_new: "The item contains no new information.",
  unreadable: "There is too little readable text to judge the item.",
  other: "The item has no more specific reason.",
};
