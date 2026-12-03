import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { withOutputWindow } from "../terminal/OutputProtocol.ts";

it.effect.each(["kin.files.subscribe", "kin.open.subscribe"])(
  "windows live updates from %s without waiting for each ack",
  (tag) =>
    Effect.gen(function* () {
      const received: string[] = [];
      const done = yield* Deferred.make<void>();
      const protocol = withOutputWindow({
        clientIds: Effect.succeed(new Set([0])),
        disconnects: yield* Queue.unbounded<number>(),
        send: () => Effect.void,
        end: () => Effect.void,
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: RpcSerialization.json.codecFor,
        run: (receive) =>
          Effect.gen(function* () {
            yield* receive(0, { _tag: "Request", id: "1", tag, payload: {}, headers: [] });
            yield* receive(0, { _tag: "Ack", requestId: "1" });
            yield* Deferred.succeed(done, undefined);
            return yield* Effect.never;
          }),
      });
      yield* protocol
        .run((_clientId, message) => Effect.sync(() => void received.push(message._tag)))
        .pipe(Effect.forkScoped);
      yield* Deferred.await(done);
      assert.deepEqual(received, ["Request"]);
    }),
);
