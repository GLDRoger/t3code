import type {
  EnvironmentId,
  KinFilesEvent,
  KinFilesListInput,
  KinFilesListResult,
  KinFilesSubscribeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/index.ts";
import {
  createEnvironmentSubscriptionAtomFamily,
  environmentSessionGenerationAtom,
} from "../state/runtime.ts";
import { createKinQueryAtomFamily, createKinRpcCommand } from "./kinAccess.ts";
import { kinGuardedRead } from "./kinClient.ts";
import { kinFilesSwitch } from "./kinFiles.ts";
import { resubscribeWhenKinReturns, retryWhileKinUnavailable } from "./kinStreams.ts";

/**
 * A Files list's refresh signal: null while Files is off or nothing has been heard yet. The host
 * counts changes from zero on each subscription, so each later session reads again.
 */
export function kinFilesRefreshTrigger(
  query: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
  live: Atom.Atom<AsyncResult.AsyncResult<KinFilesEvent, unknown>>,
  sessions: Atom.Atom<number>,
) {
  return Atom.make((get) => {
    if (kinFilesSwitch(get(query)) === "off") return null;
    return Option.match(AsyncResult.value(get(live)), {
      onNone: () => null,
      onSome: (event) => `${Math.max(0, get(sessions) - 1)}:${event.rev}`,
    });
  });
}

/**
 * Files' reads and changes on one app's connection. A folder's list reads again whenever the host
 * says something this viewer may see changed (`kin.files.subscribe` carries no data).
 */
export function makeKinFilesClient<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  const live = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "kin:files:live",
    subscribe: (input: KinFilesSubscribeInput) =>
      resubscribeWhenKinReturns(
        retryWhileKinUnavailable(subscribe("kin.files.subscribe", input)),
        Stream.empty,
        Stream.empty,
      ),
  });
  // A host with Files off has no such call: once the read says so, nothing subscribes.
  const revOf = (
    environmentId: EnvironmentId,
    input: KinFilesSubscribeInput,
    query: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
  ) =>
    kinFilesRefreshTrigger(
      query,
      live({ environmentId, input }),
      environmentSessionGenerationAtom(runtime, environmentId),
    );
  const listRead = createKinRpcCommand(runtime, {
    label: "kin:files:list:read",
    tag: "kin.files.list",
  });
  const readList = kinGuardedRead(listRead);
  return {
    /** A folder, Trash or Recent as this viewer sees it, kept current by the host's signal. */
    list: createKinQueryAtomFamily(runtime, {
      label: "kin:files:list",
      execute: Effect.fn("KinFilesClient.list")(function* (input: KinFilesListInput) {
        return yield* readList(input);
      }),
      staleTimeMs: 30_000,
      refreshTrigger: (
        target: { readonly environmentId: EnvironmentId; readonly input: KinFilesListInput },
        query: Atom.Atom<AsyncResult.AsyncResult<KinFilesListResult, unknown>>,
      ) => revOf(target.environmentId, { orgId: target.input.orgId }, query),
    }),
    get: createKinRpcCommand(runtime, { label: "kin:files:get", tag: "kin.files.get" }),
    search: createKinRpcCommand(runtime, { label: "kin:files:search", tag: "kin.files.search" }),
    makeFolder: createKinRpcCommand(runtime, {
      label: "kin:files:makeFolder",
      tag: "kin.files.makeFolder",
    }),
    upload: createKinRpcCommand(runtime, { label: "kin:files:upload", tag: "kin.files.upload" }),
    move: createKinRpcCommand(runtime, { label: "kin:files:move", tag: "kin.files.move" }),
    copy: createKinRpcCommand(runtime, { label: "kin:files:copy", tag: "kin.files.copy" }),
    rename: createKinRpcCommand(runtime, { label: "kin:files:rename", tag: "kin.files.rename" }),
    trash: createKinRpcCommand(runtime, { label: "kin:files:trash", tag: "kin.files.trash" }),
    restore: createKinRpcCommand(runtime, { label: "kin:files:restore", tag: "kin.files.restore" }),
    /** Owner level, as its `permissionAtom` says before the host checks again. */
    emptyTrash: createKinRpcCommand(runtime, {
      label: "kin:files:emptyTrash",
      tag: "kin.files.emptyTrash",
    }),
    undo: createKinRpcCommand(runtime, { label: "kin:files:undo", tag: "kin.files.undo" }),
  };
}

export type KinFilesClient = ReturnType<typeof makeKinFilesClient>;
