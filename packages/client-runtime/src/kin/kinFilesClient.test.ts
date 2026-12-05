import type { KinFilesEvent } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { kinFilesRefreshTrigger } from "./kinFilesClient.ts";

describe("kinFilesRefreshTrigger", () => {
  it("reads a shown list again after a reconnect, even when the host's count starts over", () => {
    const query = Atom.make<AsyncResult.AsyncResult<unknown, unknown>>(AsyncResult.success([]));
    const live = Atom.make<AsyncResult.AsyncResult<KinFilesEvent, unknown>>(AsyncResult.initial());
    const session = Atom.make(1);
    const trigger = kinFilesRefreshTrigger(query, live, session);
    const registry = AtomRegistry.make();
    const stop = registry.mount(trigger);
    const heard = (rev: number) =>
      registry.set(live, AsyncResult.success({ _tag: "changed", rev }));

    expect(registry.get(trigger)).toBeNull();
    heard(0);
    const first = registry.get(trigger);
    heard(1);
    const changed = registry.get(trigger);
    expect(changed).not.toEqual(first);
    // The connection came back: a new subscription counts from zero again.
    registry.set(session, 2);
    heard(0);
    expect([first, changed]).not.toContainEqual(registry.get(trigger));
    stop();
  });
});
