import { assert, it } from "@effect/vitest";
import {
  ORCHESTRATION_V2_PROVIDER_PROCESS_START_FAILURE_CODE,
  ProviderDriverKind,
  ProviderSessionId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { knownProviderFailureMessage, makeProviderFailure } from "./failure.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

it("tags session-open failures and names the Codex exit without exposing its output", () => {
  for (const [exit, status] of [
    [{ signal: "SIGILL" }, " after signal SIGILL"],
    [{ code: 134 }, " with code 134"],
    [{}, ""],
    [{ signal: "SIGILL Bearer signal-secret" }, ""],
    [{ _tag: "CodexAppServerProcessExitedError", code: 1 }, " with code 1"],
  ] as const) {
    const sessionOpenFailure = {
      _tag: "ProviderSessionOpenError",
      cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: ProviderSessionId.make("provider-session:private-id"),
        cause: {
          _tag: "AcpProcessExitedError",
          ...exit,
          pid: 4242,
          stderr: "*** SIGILL *** token=stderr-secret",
          cause: new Error("Process interrupted with private-detail"),
        },
      }),
    };
    const expected = `The provider session could not be opened: the provider process exited${status}. Check the server logs for the provider's output, then retry the turn.`;
    if ("_tag" in exit) {
      assert.equal(knownProviderFailureMessage(sessionOpenFailure), expected);
      assert.equal(
        makeProviderFailure({ cause: Cause.fail(sessionOpenFailure) }).message,
        expected,
      );
    }
    assert.equal(
      makeProviderFailure({ cause: Cause.fail(sessionOpenFailure) }).code,
      ORCHESTRATION_V2_PROVIDER_PROCESS_START_FAILURE_CODE,
    );
  }
});

it("adds a startup code without changing the diagnostic or overriding source codes", () => {
  for (const cause of [
    { _tag: "AcpSpawnError", cause: new Error("ENOENT") },
    { _tag: "ProviderAdapterProtocolError", reason: "process_start_failed" },
  ]) {
    const startup = { _tag: "ProviderAdapterTurnStartError", cause };
    assert.deepEqual(makeProviderFailure({ cause: startup, class: "provider_error" }), {
      code: ORCHESTRATION_V2_PROVIDER_PROCESS_START_FAILURE_CODE,
      class: "provider_error",
      message:
        "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.",
      retryable: null,
    });
    assert.equal(makeProviderFailure({ cause: startup, code: "native" }).code, "native");
    assert.isNull(makeProviderFailure({ cause: startup, code: null }).code);
    assert.equal(makeProviderFailure({ cause: { ...startup, code: "outer" } }).code, "outer");
    assert.isNull(makeProviderFailure({ cause: startup, class: "transport_error" }).code);
    assert.isNull(
      makeProviderFailure({ cause: { _tag: "ProviderAdapterEventStreamError", cause } }).code,
    );
  }
});
