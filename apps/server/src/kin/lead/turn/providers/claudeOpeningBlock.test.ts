import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as ClaudeAdapterV2 from "../../../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { makeFakeClaudeCli } from "../../../../orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import * as PortScanner from "../../../../preview/PortScanner.ts";
import { cachedOpeningPrompt } from "./claudeOpeningBlock.ts";

const openingBlock = {
  type: "text",
  text: "Fixture standing instructions.",
  cache_control: { type: "ephemeral", ttl: "1h" },
} as const;

const captureOffers = Effect.fnUntraced(function* (parameters: {
  readonly resume?: boolean;
  readonly leading?: typeof openingBlock;
}) {
  const cli = makeFakeClaudeCli();
  const frames = yield* Queue.unbounded<SDKUserMessage>();
  const logged: unknown[] = [];
  const options = ClaudeAdapterV2.makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
      model: "claude-sonnet-4-6",
    },
    nativeThreadId: "native-opening-block",
    resume: parameters.resume ?? false,
    cwd: null,
    environment: { PATH: "/usr/bin" },
  });
  const makePromptMapper = cachedOpeningPrompt(parameters.leading, options.resume);
  const session = yield* Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
    runner.open({
      threadId: ThreadId.make("thread-opening-block"),
      providerSessionId: ProviderSessionId.make("session-opening-block"),
      ...(makePromptMapper === undefined ? {} : { makePromptMapper }),
      options: {
        ...options,
        pathToClaudeCodeExecutable: "/opt/claude/cli.js",
        spawnClaudeCodeProcess: (options) => {
          const child = cli.spawn(options);
          let pending = "";
          child.stdin.on("data", (chunk: Buffer) => {
            pending += chunk.toString("utf8");
            for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
              const frame = JSON.parse(pending.slice(0, end));
              pending = pending.slice(end + 1);
              if (frame.type === "user") Queue.offerUnsafe(frames, frame);
            }
          });
          return child;
        },
      },
    }),
  ).pipe(
    Effect.provide(ClaudeAdapterV2.layerQueryRunner.pipe(Layer.provide(PortScanner.layerTest))),
    Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, {
      ...ProviderEventLoggers.NoOpProviderEventLoggers,
      native: {
        filePath: "/fixture/native.ndjson",
        write: (event) =>
          Effect.sync(() => {
            logged.push(event);
          }),
        close: () => Effect.void,
      },
    }),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  yield* Effect.addFinalizer(() => session.close.pipe(Effect.ignore));
  return (message: SDKUserMessage) =>
    session.offer(message).pipe(
      Effect.andThen(Queue.take(frames)),
      Effect.map((frame) => {
        const log = JSON.stringify(logged);
        assert.include(log, '"type":"prompt.offer"');
        assert.notInclude(log, openingBlock.text);
        return frame.message.content;
      }),
    );
});

it.effect("the block is prepended only on a new native session's first offer", () =>
  Effect.gen(function* () {
    const original = ClaudeAdapterV2.makeClaudeUserMessage({ text: "Original briefing." });
    for (const resume of [false, true]) {
      const offer = yield* captureOffers({ resume, leading: openingBlock });
      assert.deepEqual(
        yield* offer(original),
        resume
          ? original.message.content
          : [openingBlock, { type: "text", text: original.message.content }],
      );
      assert.deepEqual(yield* offer({ ...original, priority: "now" }), original.message.content);
      assert.deepEqual(yield* offer(original), original.message.content);
    }
  }).pipe(Effect.scoped),
);

it.effect("keeps the first offer's media and last text block after the cache block", () =>
  Effect.gen(function* () {
    const offer = yield* captureOffers({ leading: openingBlock });
    const content = [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "Zml4dHVyZQ==" },
      },
      { type: "text", text: "Original briefing with attachment." },
    ] satisfies SDKUserMessage["message"]["content"];
    const ordinary = ClaudeAdapterV2.makeClaudeUserMessage({ text: "Ignored replacement." });
    assert.deepEqual(
      yield* offer({
        ...ordinary,
        message: { ...ordinary.message, content },
      }),
      [openingBlock, ...content],
    );
  }).pipe(Effect.scoped),
);

it.effect("a T3 thread's first message and a /goal are unchanged", () =>
  Effect.gen(function* () {
    const text = "Original T3 prompt.";
    const ordinary = ClaudeAdapterV2.makeClaudeUserMessage({ text });
    const goal = ClaudeAdapterV2.makeClaudeUserMessage({ text: "/goal Stay on task" });
    const plain = yield* captureOffers({});
    assert.deepEqual(yield* plain(ordinary), ordinary.message.content);
    const offer = yield* captureOffers({ leading: openingBlock });
    assert.deepEqual(yield* offer(goal), goal.message.content);
    // The session's rules are only ever in its first block: a goal must not use it up.
    assert.deepEqual(yield* offer(ordinary), [openingBlock, { type: "text", text }]);
    assert.deepEqual(yield* offer(ordinary), ordinary.message.content);
  }).pipe(Effect.scoped),
);
