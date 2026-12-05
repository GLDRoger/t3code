// @effect-diagnostics nodeBuiltinImport:off -- Tests inspect and remove real filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as KinPersistence from "../../persistence/KinPersistence.ts";
import { makeMigratedSqliteLayer } from "../../persistence/migratedSqlite.testkit.ts";
import { make } from "../KinFiles.ts";
import { member, meera, orgId, owner, rhea, setup } from "../files.testkit.ts";

export const database = () =>
  KinPersistence.layer.pipe(Layer.provideMerge(makeMigratedSqliteLayer()));

export const fixture = Effect.gen(function* () {
  const prefix = (name: string) => NodePath.join(NodeOS.tmpdir(), name);
  const stateDir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(prefix("kin-files-model-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const mkdtemp = NodeFS.mkdtempSync;
  const mutableFS: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
  const useScopedState = vi
    .spyOn(mutableFS, "mkdtempSync")
    .mockImplementation((path, options) =>
      path === prefix("kin-files-test-") ? stateDir : mkdtemp(path, options),
    );
  NodeModule.syncBuiltinESMExports();
  const sample = yield* setup.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        useScopedState.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }),
    ),
  );
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const restart = make({ stateDir, attachmentsDir });
  const { sql } = sample;
  const addDoc = Effect.gen(function* () {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'docs', 'Docs', 'D', 1)`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, state, team_shared, fields_json)
      VALUES (${orgId}, 'brief', 'docs', 'D-1', 'Brief', 'person', ${rhea}, 'person',
        'seed:brief', 1, 1, 'open', 1, '{"home":"company"}')`;
  });
  const saveDoc = (actor: "owner" | "member", version: number, text: string) =>
    sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
        summary, operations_json, actor_kind, actor_id, via, origin_key, created_at)
      VALUES (${orgId}, 'brief', ${version}, 'markdown', ${text}, 'Brief', 'created', 'Draft',
        '[]', 'person', ${actor === "owner" ? rhea : meera}, 'owner', ${`seed:brief:${version}`}, ${version})`;
  return { ...sample, attachmentsDir, restart, addDoc, saveDoc };
});

export type Fixture = Effect.Success<typeof fixture>;

export const actors = { owner, member } as const;

const namePairs = [
  ["Case.txt", "case.txt"],
  ["Café.txt", "Cafe\u0301.txt"],
  ["Straße.txt", "STRASSE.txt"],
  ["οδος.txt", "οδοσ.txt"],
] as const;

export function probeNames(stateDir: string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(stateDir, "names-"));
  try {
    return namePairs.map(([first, other]) => {
      const path = NodePath.join(dir, first);
      NodeFS.writeFileSync(path, "probe", { flag: "wx" });
      const alternate = NodePath.join(dir, other);
      const aliases =
        NodeFS.existsSync(alternate) && NodeFS.readFileSync(alternate, "utf8") === "probe";
      const listed = NodeFS.readdirSync(dir);
      NodeFS.unlinkSync(path);
      return { first, other, aliases, listed };
    });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

export type DiskEntry = readonly [path: string, type: string, text?: string];
export function tree(root: string): Array<DiskEntry> {
  const output: Array<DiskEntry> = [];
  const scan = (dir: string, path: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const { name } = entry;
      const child = NodePath.join(dir, name);
      const relative = `${path}${name}`;
      if (entry.isDirectory()) {
        output.push([relative.normalize("NFC"), "folder"]);
        scan(child, `${relative}/`);
      } else if (entry.isFile())
        output.push([relative.normalize("NFC"), "file", NodeFS.readFileSync(child, "utf8")]);
      else output.push([relative.normalize("NFC"), "special"]);
    }
  };
  if (NodeFS.existsSync(root)) scan(root, "");
  return output.sort(
    ([left], [right]) =>
      left.localeCompare(right, "en") || (left < right ? -1 : Number(left > right)),
  );
}
