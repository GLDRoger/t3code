import { expect, it } from "@effect/vitest";

import { REFUSAL_WORDS } from "./refusalWords.ts";

it("keeps shared Kin refusals byte-identical", () => {
  expect(REFUSAL_WORDS).toEqual({
    paused: "Avalon Flow is paused by the owner, so nothing new is made until they resume it.",
    ownerOnlyWork: "Only the owner or a co-owner can do that in Work.",
    ownerOnly: "Only the owner or a co-owner can do that.",
    manageConnections: "Only the owner or a co-owner manages connections.",
    confirmSend:
      "Only the owner or a co-owner confirms what Avalon Flow sends, so nothing was sent.",
    confirmPayment: "Only the owner or a co-owner confirms money received.",
    shareItem: "Only the owner lets the team know an item",
    cardChanged: "This card changed or was answered. Look at it again.",
    expenseOnly: "Only money out can be recorded as an expense.",
    unsupportedPhoto: "Avalon Flow can't read this kind of photo: add it as a JPEG or PNG.",
    billPageUncut: "Avalon Flow couldn't cut this page",
  });
});
