// @effect-diagnostics nodeBuiltinImport:off -- Node owns the child group, byte streams and OS memory samples.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

type Stop =
  | { readonly _tag: "timedOut" }
  | { readonly _tag: "tooLarge"; readonly resource: "stdout" | "memory" }
  | { readonly _tag: "processError"; readonly message: string };

type Run = (
  | Stop
  | {
      readonly _tag: "exited";
      readonly code: number;
      readonly stdout: Uint8Array;
      readonly stderr: string;
    }
) & { readonly signal: NodeJS.Signals | null; readonly peakKib: number };

const POST_KILL_GRACE_MS = 2_000;

const residentKib = (platform: NodeJS.Platform, pid: number) =>
  new Promise<number | undefined>((resolve) => {
    if (platform === "linux")
      return NodeFS.readFile(`/proc/${pid}/status`, "utf8", (error, text) =>
        resolve(error ? undefined : Number(/^VmRSS:\s+(\d+)/m.exec(text)?.[1] ?? Number.NaN)),
      );
    NodeChildProcess.execFile(
      "/bin/ps",
      ["-o", "rss=", "-p", String(pid)],
      { timeout: 2_000, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : Number(stdout.trim())),
    );
  });

/** Keep limits in force until the child and its stdio are closed, not just until it exits. */
export const runCapped = Effect.fn("Kin.runCapped")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly deadlineWinsUntilClose?: boolean;
  readonly maxStdout: number;
  readonly maxStderr?: number;
  readonly maxResidentKib?: number;
  readonly stdin?:
    | string
    | Uint8Array
    | { readonly sensitivePrefix: () => Uint8Array; readonly bytes: Uint8Array };
}) {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.callback<Run>((resume) => {
    const grouped = platform !== "win32";
    const maxStderr = input.maxStderr ?? 64 * 1024;
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: { ...input.env },
      shell: false,
      stdio: [
        input.stdin === undefined ? "ignore" : "pipe",
        "pipe",
        maxStderr === 0 ? "ignore" : "pipe",
      ],
      windowsHide: true,
      detached: grouped,
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    const killWithGrace = () => {
      if (grace !== undefined) return;
      // @effect-diagnostics-next-line globalTimers:off -- Descendants may keep the child's pipes open after it exits.
      grace = setTimeout(() => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, POST_KILL_GRACE_MS);
      try {
        if (child.pid !== undefined && grouped) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
      child.kill("SIGKILL");
    };

    let stopped: Stop | undefined;
    let closing = false;
    const stop = (why: Stop) => {
      if (closing || stopped !== undefined) return;
      stopped = why;
      killWithGrace();
    };
    // @effect-diagnostics-next-line globalTimersInEffect:off -- Node's child deadline does not depend on the fiber clock.
    const timer = setTimeout(() => {
      if (input.deadlineWinsUntilClose && stopped?._tag === "tooLarge")
        stopped = { _tag: "timedOut" };
      else stop({ _tag: "timedOut" });
    }, input.timeoutMs);
    let peakKib = 0;
    let sampling = false;
    const maxResidentKib = input.maxResidentKib;
    const watch =
      maxResidentKib === undefined || platform === "win32"
        ? undefined
        : // @effect-diagnostics-next-line globalTimersInEffect:off -- OS resident-memory samples follow wall time.
          setInterval(() => {
            if (sampling || closing || stopped !== undefined || child.pid === undefined) return;
            sampling = true;
            void residentKib(platform, child.pid).then((kib) => {
              sampling = false;
              if (closing || stopped !== undefined || kib === undefined || !Number.isFinite(kib))
                return;
              peakKib = Math.max(peakKib, kib);
              if (kib > maxResidentKib) stop({ _tag: "tooLarge", resource: "memory" });
            });
          }, 250);

    const chunks: Array<Buffer> = [];
    let size = 0;
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopped !== undefined) return;
      size += chunk.length;
      if (size > input.maxStdout) stop({ _tag: "tooLarge", resource: "stdout" });
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxStderr) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => stop({ _tag: "processError", message: error.message }));
    const clearTimers = () => {
      clearTimeout(timer);
      clearInterval(watch);
    };
    const closed = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        clearTimers();
        clearTimeout(grace);
        resolve();
        if (closing) return;
        closing = true;
        if (stopped !== undefined) return resume(Effect.succeed({ ...stopped, signal, peakKib }));
        const stdout = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          stdout.set(chunk, offset);
          offset += chunk.length;
        }
        resume(
          Effect.succeed({
            _tag: "exited",
            code: code ?? -1,
            signal,
            stdout,
            stderr,
            peakKib,
          }),
        );
      });
    });

    const stdin = input.stdin;
    if (stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => undefined);
      if (typeof stdin === "string" || stdin instanceof Uint8Array) {
        child.stdin.end(stdin);
      } else {
        const prefix = stdin.sensitivePrefix();
        child.stdin.once("close", () => prefix.fill(0));
        child.stdin.write(prefix);
        child.stdin.end(stdin.bytes);
      }
    }
    return Effect.promise(() => {
      clearTimers();
      if (!closing) {
        closing = true;
        killWithGrace();
      }
      return closed;
    });
  });
});
