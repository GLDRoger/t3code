import * as PlatformError from "effect/PlatformError";
import * as AcpError from "./errors.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { it, assert } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AcpProtocol from "./protocol.ts";

it.layer(NodeServices.layer)("effect-acp protocol", (it) => {
  it.effect("reports the process exit when a write fails before the input stream ends", () =>
    Effect.gen(function* () {
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.never,
          stdout: () =>
            Sink.forEach(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "Stdio",
                  method: "write",
                  description: "write EPIPE",
                }),
              ),
            ),
          stderr: () => Sink.drain,
        }),
        terminationError: Effect.succeed(new AcpError.AcpProcessExitedError({ code: 134 })),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      const failed = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.flip, Effect.orDie);
      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, AcpError.AcpProcessExitedError);
      assert.equal((error as AcpError.AcpProcessExitedError).code, 134);
      assert.strictEqual(failed, error);
    }),
  );
});
