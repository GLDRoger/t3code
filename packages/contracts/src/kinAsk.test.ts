import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { decodeKinAskBlocks, KinAskBlocks, KinAskButton, KinAskSubmit } from "./kinAsk.ts";
import { KinChoiceCardState } from "./kinChat.ts";

const decodeCardState = Schema.decodeUnknownSync(KinChoiceCardState);
const decodeButton = Schema.decodeUnknownSync(KinAskButton);
const encodeBlocks = Schema.encodeSync(KinAskBlocks);
const button = { id: "yes", label: "Ship it", main: true, does: "answer" } as const;
const blocks = { v: 1, show: [], ask: [], buttons: [button] };

it("keeps known block fields and falls back to the text of an unknown type", () => {
  const text = { type: "text", text: "Ready to ship.", heading: true, fallback: "Ready to ship." };
  const unknown = { type: "future_block", fallback: "A future block." };
  const value = {
    ...blocks,
    show: [text, { ...unknown, ignored: true }],
    ask: [{ ...unknown, ignored: true }],
  };
  expect(decodeKinAskBlocks(value)).toStrictEqual({
    ...blocks,
    show: [text, unknown],
    ask: [unknown],
  });
});

it("returns null for malformed blocks without rejecting the legacy card", () => {
  const card = {
    question: "Ship today?",
    detail: "The shipment is ready.",
    options: [
      { optionId: "yes", label: "Ship it", kind: "yes" },
      { optionId: "no", label: "Wait", kind: "no" },
    ],
    answer: null,
  };
  const text = { type: "text", text: "x".repeat(2001), fallback: "Ready to ship." };
  for (const malformed of [
    null,
    { ...blocks, show: [text] },
    { ...blocks, ask: [{ ...text, text: "Ready to ship." }] },
    { ...blocks, show: [{ type: "future_block" }] },
  ]) {
    expect(decodeKinAskBlocks(malformed)).toBeNull();
    expect(decodeCardState({ ...card, blocks: malformed })).toStrictEqual({
      ...card,
      blocks: malformed,
    });
  }
});

it("refuses two main buttons", () => {
  expect(
    decodeKinAskBlocks({ ...blocks, buttons: [button, { ...button, id: "no", label: "Wait" }] }),
  ).toBeNull();
});

it("accepts a registry name, not a URL, extra action payload, or free-form verb", () => {
  const decode = Schema.decodeUnknownOption(KinAskButton);
  const action = { ...button, does: { action: "money.record_receipt" } };
  expect(decode(action)).toMatchObject({ _tag: "Some", value: action });
  expect(decodeButton({ ...action, does: { ...action.does, url: "x" } })).toStrictEqual(action);
  for (const does of [
    { action: "", url: "x" },
    { action: "https://example.invalid/pay" },
    "money.record_receipt",
  ]) {
    expect(decode({ ...button, does })._tag).toBe("None");
  }
});

it("decodes submitted values only within the field bounds", () => {
  const decode = Schema.decodeUnknownOption(KinAskSubmit);
  const value = {
    button: "yes",
    values: { amount: "100.00" },
    words: "Ready.",
    attachmentId: "att_1",
  };
  expect(decode(value)).toMatchObject({ _tag: "Some", value });
  for (const invalid of [
    { ...value, values: { ["x".repeat(41)]: "100.00" } },
    { ...value, values: { amount: "x".repeat(201) } },
    { ...value, words: "x".repeat(2001) },
  ]) {
    expect(decode(invalid)._tag).toBe("None");
  }
});

const question = {
  type: "question",
  id: "q1",
  question: "Which expenses were for work?",
  options: [
    {
      label: "Taxi",
      value: "c1",
      description: "Airport transfer",
      preview: "**₹1,840**",
      reason: true,
    },
    { label: "Hotel", value: "c2" },
  ],
  multiSelect: true,
  required: true,
  allowCustomAnswer: false,
  files: 5,
  fallback: "Which expenses were for work?",
};

it("round-trips richer question blocks and their reply", () => {
  const value = {
    ...blocks,
    v: 2,
    ask: [question, { ...question, id: "q2", options: [], required: false }],
    buttons: [{ id: "send", label: "Send answers", does: "submit" }],
    reply: {
      requestId: "ask-14",
      answers: { q1: ["c1"] },
      attachmentsByQuestionId: {},
    },
  };
  const decoded = decodeKinAskBlocks(value);
  expect(decoded).toStrictEqual(value);
  if (decoded === null) throw new Error("expected richer blocks");
  expect(encodeBlocks(decoded)).toStrictEqual(value);
});

it("keeps today's fill card unchanged", () => {
  const value = {
    ...blocks,
    ask: [
      {
        type: "value",
        id: "amount",
        label: "Amount",
        fallback: "Amount",
        value: "100.00",
        format: "amount",
      },
      { type: "words", id: "note", label: "Note", fallback: "Note" },
      { type: "attach", id: "receipt", label: "Receipt", fallback: "Receipt" },
    ],
  };
  expect(decodeKinAskBlocks(value)).toStrictEqual(value);
});

it.each([
  [
    "a fifth input",
    [
      question,
      ...Array.from({ length: 4 }, (_, i) => ({
        type: "words",
        id: `words-${i}`,
        label: "Note",
        fallback: "Note",
      })),
    ],
  ],
  ["a fourth question", Array.from({ length: 4 }, (_, i) => ({ ...question, id: `q${i}` }))],
  [
    "a seventh choice",
    [
      {
        ...question,
        options: Array.from({ length: 7 }, (_, i) => ({
          label: `Choice ${i}`,
          value: `c${i}`,
        })),
      },
    ],
  ],
  ["a sixth file slot", [{ ...question, files: 6 }]],
  ["zero file slots", [{ ...question, files: 0 }]],
  ["a long question", [{ ...question, question: "x".repeat(241) }]],
  ["a long header", [{ ...question, header: "x".repeat(61) }]],
  ["an initial answer", [{ ...question, initialAnswer: "c1" }]],
  ["an absent required flag", [{ ...question, required: undefined }]],
  ["an absent custom-answer flag", [{ ...question, allowCustomAnswer: undefined }]],
  ["duplicate question ids", [question, { ...question, id: " q1 " }]],
  [
    "duplicate option values within one question",
    [
      {
        ...question,
        options: [
          { label: "Taxi", value: "c1" },
          { label: "Hotel", value: " c1 " },
        ],
      },
    ],
  ],
  [
    "a question mixed with a plain field",
    [question, { type: "value", id: "amount", label: "Amount", fallback: "Amount" }],
  ],
  ["a long label", [{ ...question, options: [{ label: "x".repeat(81), value: "c1" }] }]],
  [
    "a long description",
    [{ ...question, options: [{ label: "Taxi", value: "c1", description: "x".repeat(161) }] }],
  ],
  [
    "a long preview",
    [{ ...question, options: [{ label: "Taxi", value: "c1", preview: "x".repeat(1501) }] }],
  ],
])("refuses %s", (_name, ask) => {
  expect(decodeKinAskBlocks({ ...blocks, v: 2, ask })).toBeNull();
});

it.each([
  ["a v1 question", { ...blocks, ask: [question] }],
  ["a question in the show slot", { ...blocks, v: 2, show: [question] }],
])("refuses %s", (_name, value) => {
  expect(decodeKinAskBlocks(value)).toBeNull();
});

it("decodes rich submits without replacing the plain fields", () => {
  const decode = Schema.decodeUnknownOption(KinAskSubmit);
  const value = {
    button: "send",
    answers: { q1: ["c1", "c2"], q2: "Custom words", q3: [] },
    reasons: { q1: "Paid from the business account." },
    files: { q2: ["att_1"] },
  };
  expect(decode(value)).toMatchObject({ _tag: "Some", value });
  for (const invalid of [
    { ...value, answers: { q1: [false] } },
    { ...value, answers: { q1: "x".repeat(2001) } },
    { ...value, answers: { q1: ["c1", " c1 "] } },
    { ...value, answers: { q1: Array.from({ length: 7 }, (_, i) => `c${i}`) } },
    { ...value, answers: { ...value.answers, q4: "One more" } },
    { ...value, reasons: { q1: " 	 " } },
    { ...value, reasons: { q1: "x".repeat(501) } },
    { ...value, reasons: { q1: "One", q2: "Two", q3: "Three", q4: "Four" } },
    { ...value, files: { q2: [] } },
    { ...value, files: { q2: ["att_1", " att_1 "] } },
    { ...value, files: { q2: Array.from({ length: 6 }, (_, i) => `att_${i}`) } },
    { ...value, files: { q1: ["att_1"], q2: ["att_2"], q3: ["att_3"], q4: ["att_4"] } },
  ]) {
    expect(decode(invalid)._tag).toBe("None");
  }
});
