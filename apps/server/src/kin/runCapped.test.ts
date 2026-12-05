// @effect-diagnostics nodeBuiltinImport:off -- real subprocess events pin exit and pipe cleanup.
import * as NodeChildProcess from "node:child_process";

import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import { runCapped } from "./runCapped.ts";

vi.mock("node:child_process", { spy: true });

it.live("stops a child at the time cap and at the output cap, and gives it no environment", () =>
  Effect.gen(function* () {
    const run = (script: string, timeoutMs = 10_000) =>
      runCapped({
        command: "/bin/sh",
        args: ["-c", script],
        env: {},
        cwd: "/",
        timeoutMs,
        maxStdout: 1000,
      });
    assert.strictEqual((yield* run("sleep 30", 200))._tag, "timedOut");
    assert.strictEqual((yield* run("while :; do echo xxxxxxxxxxxxxxxx; done"))._tag, "tooLarge");
    assert.strictEqual((yield* run("sleep 86400 & sleep 86400", 200))._tag, "timedOut");
    assert.strictEqual((yield* run("sleep 86400 & head -c 4000 /dev/zero; wait"))._tag, "tooLarge");
    const exited = yield* run("printf '%s' \"$HOME$USER$T3CODE_HOME\"; echo broken >&2; exit 3");
    assert.deepStrictEqual(
      exited._tag === "exited"
        ? [exited.code, new TextDecoder().decode(exited.stdout), exited.stderr.trim()]
        : [],
      [3, "", "broken"],
    );
    const missing = yield* runCapped({
      command: "/nonexistent-kin-helper",
      args: [],
      env: {},
      cwd: "/",
      timeoutMs: 10_000,
      maxStdout: 1000,
    });
    assert.include(missing, { _tag: "processError", signal: null });
  }),
);

it.live("writes string, binary, and framed input through stdin", () =>
  Effect.gen(function* () {
    const options = {
      command: "/bin/cat",
      args: [],
      env: {},
      cwd: "/",
      timeoutMs: 10_000,
      maxStdout: 1000,
    };
    const prefix = Uint8Array.of(1, 0, 0, 0, 42);
    for (const [stdin, expected] of [
      ["note", Array.from(new TextEncoder().encode("note"))],
      [Uint8Array.of(0, 255), [0, 255]],
      [{ sensitivePrefix: () => prefix, bytes: Uint8Array.of(0, 255) }, [1, 0, 0, 0, 42, 0, 255]],
    ] as const) {
      const run = yield* runCapped({ ...options, stdin });
      assert.deepStrictEqual(
        run._tag === "exited" ? [run.code, Array.from(run.stdout)] : [run._tag],
        [0, Array.from(expected)],
      );
    }
    assert.deepStrictEqual(Array.from(prefix), [0, 0, 0, 0, 0]);
  }),
);

it.live("reaps a helper stopped at the deadline even while its stdin write is pending", () => {
  const options = {
    command: "/bin/sh",
    args: ["-c", "kill -STOP $$"],
    env: {},
    cwd: "/",
    timeoutMs: 200,
    maxStdout: 1000,
    stdin: new Uint8Array(4 * 1024 * 1024),
  };
  return Effect.map(runCapped(options), (run) =>
    assert.include(run, { _tag: "timedOut", signal: "SIGKILL" }),
  );
});

it.live("stops a helper once its sampled resident memory exceeds the supplied cap", () => {
  const options = {
    command: "/bin/sh",
    args: ["-c", "kill -STOP $$"],
    env: {},
    cwd: "/",
    timeoutMs: 10_000,
    maxStdout: 1000,
    maxResidentKib: 1,
  };
  return Effect.map(runCapped(options), (run) => {
    assert.include(run, { _tag: "tooLarge", resource: "memory", signal: "SIGKILL" });
    assert.isAbove(run.peakKib, options.maxResidentKib);
  });
});

it.live("returns the stop even if a descendant holds stdout open", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const executable = yield* HostProcess.ExecutablePath;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let descendantPid: number | undefined;
    try {
      const timeoutMs = 10_000;
      const result = yield* Effect.forkChild(
        runCapped({
          command: executable,
          args: [
            "-e",
            `const child = require("node:child_process").spawn("/bin/sh", ["-c", "kill -STOP $$"], {
            detached: true,
            stdio: ["ignore", "inherit", "ignore"],
          });
          require("node:fs").writeSync(2, String(child.pid));`,
          ],
          env: {},
          timeoutMs,
          maxStdout: 1000,
        }),
        { startImmediately: true },
      );
      const child: NodeChildProcess.ChildProcess = vi
        .mocked(NodeChildProcess.spawn)
        .mock.results.at(-1)!.value;
      const exited = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      const pid = yield* Effect.promise(
        () =>
          new Promise<Buffer | undefined>((resolve) => {
            child.stderr!.once("data", resolve).once("end", () => resolve(undefined));
          }),
      );
      descendantPid = Number(String(pid));
      assert.isTrue(Number.isSafeInteger(descendantPid) && descendantPid > 0);

      vi.advanceTimersByTime(timeoutMs);
      assert.deepStrictEqual(yield* Effect.promise(() => exited), {
        code: null,
        signal: "SIGKILL",
      });
      assert.isFalse(child.stdout!.destroyed);

      vi.advanceTimersToNextTimer();
      assert.isTrue(child.stdout!.destroyed);
      assert.include(yield* Fiber.join(result), { _tag: "timedOut", signal: "SIGKILL" });
    } finally {
      vi.useRealTimers();
      if (descendantPid !== undefined && descendantPid > 0) process.kill(descendantPid, "SIGKILL");
    }
  }),
);

it.live("keeps the exit outcome when the child closes stdin early", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const prefix = Uint8Array.of(1, 0, 0, 0, 42);
    const result = yield* Effect.forkChild(
      runCapped({
        command: "/bin/sh",
        args: ["-c", "exec 0<&-; printf done"],
        env: {},
        timeoutMs: 10_000,
        maxStdout: 1000,
        stdin: { sensitivePrefix: () => prefix, bytes: new Uint8Array(8 * 1024 * 1024) },
      }),
      { startImmediately: true },
    );
    const child: NodeChildProcess.ChildProcess = vi
      .mocked(NodeChildProcess.spawn)
      .mock.results.at(-1)!.value;
    const error = yield* Effect.promise(
      () =>
        new Promise<Error | undefined>((resolve) => {
          child.stdin!.once("error", resolve).once("close", () => resolve(undefined));
        }),
    );
    assert.propertyVal(error, "code", "EPIPE");
    const run = yield* Fiber.join(result);
    assert.deepStrictEqual(
      run._tag === "exited" ? [run.code, new TextDecoder().decode(run.stdout)] : [run._tag],
      [0, "done"],
    );
    assert.deepStrictEqual(Array.from(prefix), [0, 0, 0, 0, 0]);
  }),
);
