import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { EnvironmentId, KinChatId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const world = vi.hoisted(() => ({
  sends: [] as Array<{ readonly environmentId: string; readonly input: Record<string, unknown> }>,
  /** Set while the host drops: the send fails as the connection goes. */
  dropping: null as (() => void) | null,
}));

vi.mock(import("@t3tools/client-runtime/kin/kinRunCommand"), () => ({
  runKinCommand: (async (_registry: unknown, _command: unknown, request: never) => {
    world.sends.push(request);
    if (world.dropping) {
      world.dropping();
      return { _tag: "Failure", cause: Cause.fail(new Error("socket closed")) };
    }
    const { input } = request as { input: { chatId: string; clientMessageId: string } };
    return {
      _tag: "Success",
      value: { chatId: input.chatId, clientMessageId: input.clientMessageId, messageId: "m-1" },
    };
  }) as never,
}));

const atoms = vi.hoisted(() => ({
  presentations: null as unknown,
  generation: null as unknown,
}));
vi.mock(import("../state/presentation"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const presentations = Atom.make(new Map()).pipe(Atom.keepAlive);
  atoms.presentations = presentations;
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: presentations,
    },
  } as never;
});
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const generation = Atom.family((_id: string) => Atom.make(1).pipe(Atom.keepAlive));
  atoms.generation = generation;
  return {
    ...(await importOriginal()),
    environmentSessionGenerationAtom: ((_runtime: unknown, id: string) => generation(id)) as never,
  };
});
vi.mock(import("./kinClient"), async (importOriginal) => {
  const actual = await importOriginal();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const orgs = Atom.make(AsyncResult.success({ orgs: [], me: [{ personId: "rhea" }] }));
  return { ...actual, kinClient: { ...actual.kinClient, orgs: () => orgs } as never };
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { deliverKinOutbox, kinOutbox, startKinOutbox } from "./kinOutbox";

const shore = EnvironmentId.make("env-tidewater");
const harbor = EnvironmentId.make("env-harbor");
const chatId = KinChatId.make("chat-team-room");

const presentations = () =>
  atoms.presentations as Atom.Writable<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
const generation = (id: EnvironmentId) =>
  (atoms.generation as (id: string) => Atom.Writable<number>)(id);

function connect(...connected: ReadonlyArray<EnvironmentId>) {
  appAtomRegistry.set(
    presentations(),
    new Map(
      [shore, harbor].map((id) => [
        id,
        { connection: { phase: connected.includes(id) ? "connected" : "disconnected" } } as never,
      ]),
    ),
  );
}

const sentIds = () =>
  world.sends.map((send) => `${send.environmentId} ${String(send.input.clientMessageId)}`);

describe("delivering held messages in the browser", () => {
  it("sends to connected hosts only, once each, and again under the same id on a new session", async () => {
    window.localStorage.clear();
    connect(shore);
    startKinOutbox();

    const toShore = await kinOutbox.enqueue({ environmentId: shore, chatId, body: "Invoice sent" });
    const toHarbor = await kinOutbox.enqueue({ environmentId: harbor, chatId, body: "Call Zoya" });
    if (toShore._tag !== "queued" || toHarbor._tag !== "queued") throw new Error("not queued");
    const shoreId = toShore.entry.clientMessageId;
    const harborId = toHarbor.entry.clientMessageId;

    void deliverKinOutbox();
    await vi.waitFor(() => expect(sentIds()).toEqual([`${shore} ${shoreId}`]));
    expect(world.sends[0]).toEqual({
      environmentId: shore,
      input: { chatId, clientMessageId: shoreId, body: "Invoice sent" },
    });

    connect(shore, harbor);
    await vi.waitFor(() =>
      expect(sentIds()).toEqual([`${shore} ${shoreId}`, `${harbor} ${harborId}`]),
    );
    connect(shore, harbor);
    await kinOutbox.flushWrites();
    expect(sentIds()).toHaveLength(2);

    world.dropping = () => connect(shore);
    const later = await kinOutbox.enqueue({ environmentId: harbor, chatId, body: "Meera signs" });
    if (later._tag !== "queued") throw new Error("not queued");
    void deliverKinOutbox();
    await vi.waitFor(() => expect(sentIds()).toHaveLength(3));
    // The host comes back on a new session, which sends at once rather than after the wait.
    world.dropping = null;
    appAtomRegistry.set(generation(harbor), 2);
    connect(shore, harbor);
    await vi.waitFor(() => expect(sentIds()).toHaveLength(4));
    expect(sentIds().slice(2)).toEqual([
      `${harbor} ${later.entry.clientMessageId}`,
      `${harbor} ${later.entry.clientMessageId}`,
    ]);
  });
});
