import { expect, it } from "@effect/vitest";
import {
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

it.effect.each(["usageLimitContinuationOfRunId"] as const)(
  "waitForThread follows %s instead of the cut run",
  (continuationField) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:wait-restart");
      const threadId = ThreadId.make("thread:thread-management:wait-restart");
      const runId = RunId.make("run:thread-management:wait-restart");
      const continuationId = RunId.make("run:thread-management:wait-restart:2");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      let runs: Array<{
        id: RunId;
        status: OrchestrationV2Run["status"];
        restartContinuationOfRunId?: RunId;
        usageLimitContinuationOfRunId?: RunId;
      }> = [{ id: runId, status: "cancelled" }];
      let pending = true;
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
            awaitRestartContinuation: () => Effect.never,
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const fiber = yield* service
        .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
        .pipe(Effect.forkChild);
      yield* Deferred.await(subscribed);
      const continuation = { id: continuationId, [continuationField]: runId };
      runs = [...runs, { ...continuation, status: "running" }];
      pending = false;
      yield* Queue.offer(
        events,
        stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
      );
      runs = [runs[0]!, { ...continuation, status: "completed" }];
      yield* Queue.offer(
        events,
        stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
      );
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject({
        timedOut: false,
        run: { id: continuationId, status: "completed" },
      });
    }),
);
