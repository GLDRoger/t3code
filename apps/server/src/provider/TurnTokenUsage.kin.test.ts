import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  normalizeClaudeTurnTokenUsage,
  recordClaudeRequestUsage,
  runningClaudeTurnTokenUsage,
  type ClaudeTurnRequests,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  makeCodexTurnTokenUsageState,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it.effect("counts no extra usage when a Codex retry replays an older snapshot", () =>
    Effect.sync(() => {
      const state = makeCodexTurnTokenUsageState();
      state.activeTurnId = "turn-5";
      const first = update(breakdown(1_010, 505, 102), breakdown(10, 5, 2));
      const second = update(breakdown(1_030, 515, 108), breakdown(20, 10, 6));
      for (const frame of [first, second, first, second]) {
        accumulateCodexTurnTokenUsage(state, "turn-5", frame);
      }
      expect(completeCodexTurnTokenUsage(state, "turn-5", true)).toMatchObject({
        inputTokens: 30,
        cachedInputTokens: 15,
        outputTokens: 8,
      });
    }),
  );

  it.effect("ignores a completed Codex turn's late update between two active-turn snapshots", () =>
    Effect.sync(() => {
      const state = makeCodexTurnTokenUsageState();
      state.activeTurnId = "turn-4";
      accumulateCodexTurnTokenUsage(state, "turn-4", update(breakdown(90, 8, 18)));
      completeCodexTurnTokenUsage(state, "turn-4", true);
      state.activeTurnId = "turn-5";
      accumulateCodexTurnTokenUsage(
        state,
        "turn-5",
        update(breakdown(104, 12, 21), breakdown(4, 2, 1)),
      );
      accumulateCodexTurnTokenUsage(state, "turn-4", update(breakdown(100, 10, 20)));
      accumulateCodexTurnTokenUsage(
        state,
        "turn-5",
        update(breakdown(110, 15, 24), breakdown(6, 3, 3)),
      );
      expect(completeCodexTurnTokenUsage(state, "turn-5", true)).toMatchObject({
        inputTokens: 10,
        cachedInputTokens: 5,
        outputTokens: 4,
      });
      expect(completeCodexTurnTokenUsage(state, "missing", false).usageStatus).toBe("unavailable");
    }),
  );

  it("adds a running Claude turn's requests once each, with subagents as other usage", () => {
    const requests: ClaudeTurnRequests = new Map();
    const first = {
      input_tokens: 1_000,
      cache_read_input_tokens: 57_000,
      cache_creation_input_tokens: 2_000,
      output_tokens: 1,
    };
    // message_start, message_delta, then the assistant snapshot of the same request.
    recordClaudeRequestUsage(requests, "msg_1", first, false);
    recordClaudeRequestUsage(requests, "msg_1", { ...first, output_tokens: 1_500 }, false);
    recordClaudeRequestUsage(requests, "msg_1", { ...first, output_tokens: 1_500 }, false);
    recordClaudeRequestUsage(
      requests,
      "msg_2",
      { input_tokens: 500, cache_read_input_tokens: 60_000, output_tokens: 700 },
      false,
    );
    const subagent = {
      input_tokens: 10,
      cache_read_input_tokens: 14_652,
      cache_creation_input_tokens: 5_662,
    };
    recordClaudeRequestUsage(requests, "msg_sub", { ...subagent, output_tokens: 56 }, true);
    recordClaudeRequestUsage(requests, "msg_sub", { ...subagent, output_tokens: 4 }, true);
    expect(runningClaudeTurnTokenUsage(requests)).toEqual({
      usageStatus: "partial",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 120_500,
      cachedInputTokens: 117_000,
      cacheCreationTokens: 2_000,
      outputTokens: 2_200,
      otherUsage: { inputTokens: 20_324, outputTokens: 56 },
    });
    // A turn that ends with no result, or a zeroed one, keeps what its requests used.
    for (const result of [undefined, { subtype: "error_during_execution" as const, usage: {} }]) {
      expect(
        normalizeClaudeTurnTokenUsage(result, true, "interrupted", [], { requests }),
      ).toMatchObject({ usageStatus: "partial", inputTokens: 120_500, outputTokens: 2_200 });
    }
  });

  it.effect(
    "keeps observed Claude subagent usage when a stopped result only measures the main agent",
    () =>
      Effect.sync(() => {
        const requests: ClaudeTurnRequests = new Map();
        recordClaudeRequestUsage(
          requests,
          "msg_3",
          { input_tokens: 100, output_tokens: 20 },
          false,
        );
        recordClaudeRequestUsage(requests, "msg_4", { input_tokens: 60, output_tokens: 12 }, true);
        const result = {
          subtype: "error_during_execution" as const,
          usage: { input_tokens: 100, output_tokens: 20 },
        };
        for (const ledger of [undefined, { inputTokens: 120, outputTokens: 25 }]) {
          expect(
            normalizeClaudeTurnTokenUsage(result, true, "interrupted", [], { requests, ledger }),
          ).toMatchObject({
            usageStatus: "partial",
            inputTokens: 100,
            outputTokens: 20,
            otherUsage: { inputTokens: 60, outputTokens: 12 },
          });
        }
      }),
  );
});
