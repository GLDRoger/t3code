// @effect-diagnostics nodeBuiltinImport:off -- Runs a Files operation in a process the test can stop after a syscall.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { make } from "../KinFiles.ts";

export type Operation =
  | "folder"
  | "folder move"
  | "copy"
  | "case"
  | "move"
  | "trash"
  | "restore"
  | "purge"
  | "replace";
const fs = NodeFS.promises;
export type Boundary = {
  method: "mkdir" | "copyFile" | "writeFile" | "link" | "rename" | "unlink" | "rmdir" | "rm";
  path: string;
  argument?: 1;
  before?: true;
};
export type CrashInput = {
  operation: Operation;
  boundary: Boundary;
  filename: string;
  stateDir: string;
  org: string;
  person: string;
  company: string;
  destination: string;
  item: string;
  folder: string;
};
export const stoppedAfterSyscall = 73;

function stopAfter(stateDir: string, boundary: Boundary) {
  const name = new RegExp(boundary.path, "u");
  const execution = fs[boundary.method] as (...args: Array<unknown>) => Promise<unknown>;
  Object.defineProperty(fs, boundary.method, {
    value: async (...args: Array<unknown>) => {
      const path = args[boundary.argument ?? 0];
      const matches =
        typeof path === "string" &&
        name.test(NodePath.relative(stateDir, path).split(NodePath.sep).join("/"));
      if (matches && boundary.before) process.exit(stoppedAfterSyscall);
      const result = await execution(...args);
      if (matches) process.exit(stoppedAfterSyscall);
      return result;
    },
  });
}

const main = (input: CrashInput) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(60_000);
    const { stateDir, boundary, company, destination, item, folder } = input;
    const org = KinOrgId.make(input.org);
    const actor = {
      _tag: "person",
      personId: KinPersonId.make(input.person),
      ownTap: true,
    } as const;
    const files = yield* make({ stateDir, attachmentsDir: NodePath.join(stateDir, "attachments") });
    yield* files.list(org, actor, {});
    stopAfter(stateDir, boundary);
    switch (input.operation) {
      case "folder":
        yield* files.makeFolder(org, actor, company, "New");
        break;
      case "folder move":
        yield* files.move(org, actor, [folder], destination);
        break;
      case "copy":
        yield* files.copy(org, actor, [item], destination);
        break;
      case "case":
        yield* files.rename(org, actor, item, "KEPT.txt");
        break;
      case "move":
        yield* files.move(org, actor, [item], destination);
        break;
      case "trash":
        yield* files.trash(org, actor, [item]);
        break;
      case "restore":
        yield* files.restore(org, actor, [item]);
        break;
      case "purge":
        yield* files.emptyTrash(org, actor, 1);
        break;
      case "replace":
        yield* files.syncDoc(org, "brief");
        break;
    }
    throw new Error(`Files completed ${input.operation} without reaching ${boundary.method}`);
  }).pipe(
    Effect.provide(
      Layer.merge(NodeSqliteClient.layer({ filename: input.filename }), TestClock.layer()),
    ),
  );

if (import.meta.main) await Effect.runPromise(main(JSON.parse(process.argv[2]!) as CrashInput));
