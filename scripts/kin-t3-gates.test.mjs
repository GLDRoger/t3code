import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { footprintGate, newFilesGate, upstreamBaseProblem } from "./kin-t3-gates.mjs";

const t3 = "apps/server/src/server.ts";
const kinOwned = ["apps/server/src/kin/**", "packages/contracts/src/kin*", "**/*.kin.test.ts"];
const reason = "Keep the shared registration visible";

it.each([
  { scenario: "one added line", before: 4, after: 5, messages: [], failures: 1, excuses: 0 },
  { scenario: "equal footprint", before: 2, after: 2, messages: [], failures: 0, excuses: 0 },
  { scenario: "smaller footprint", before: 4, after: 1, messages: [], failures: 0, excuses: 0 },
  { scenario: "one line rewritten", before: 0, after: 2, messages: [], failures: 1, excuses: 0 },
  {
    scenario: "a real reason",
    before: 0,
    after: 2,
    messages: [`hook\n\nT3-file: ${t3}: ${reason}`],
    failures: 0,
    excuses: 1,
  },
  {
    scenario: "a short reason",
    before: 0,
    after: 2,
    messages: [`T3-file: ${t3}: hook\nUnrelated long line`],
    failures: 1,
    excuses: 0,
  },
])("checks footprint growth: $scenario", ({ before, after, messages, failures, excuses }) => {
  const result = footprintGate([{ file: t3, before, after }], messages);
  assert.lengthOf(result.failures, failures);
  assert.lengthOf(result.excused, excuses);
  if (failures) assert.include(result.failures[0], `${t3}: ${before} → ${after} lines`);
  if (excuses) assert.include(result.excused[0], `${t3}: 0 → 2 lines (+2) — ${reason}`);
});

it.each([
  { file: "apps/server/src/new.ts", failures: 1 },
  { file: "apps/server/src/new.ts", claim: "apps/server/src/new.ts", failures: 0 },
  { file: "apps/server/src/kin/a/b.ts", failures: 0 },
  { file: "packages/contracts/src/kin/a.ts", failures: 1 },
  { file: "packages/contracts/src/kinTypes.ts", failures: 0 },
  { file: "server.kin.test.ts", failures: 0 },
  { file: "apps/server/src/server.kin.test.ts", failures: 0 },
  { file: "apps/server/src/i18n/catalog.json", failures: 1 },
  { file: "apps/server/src/routeTree.gen.ts", failures: 0 },
  { file: "pnpm-lock.yaml", failures: 0 },
  { file: ".repos/vendor.ts", failures: 0 },
  { file: "apps/server/src/new.ts", from: "apps/server/src/kin/old.ts", failures: 1 },
  { file: "apps/server/src/new.ts", from: t3, failures: 0 },
])("checks new path: $file (from=$from, claim=$claim)", ({ file, from, claim, failures }) => {
  const result = newFilesGate(
    [{ from, file }],
    claim ? [...kinOwned, claim] : kinOwned,
    kinOwned,
    (path) => path === t3,
  );
  assert.lengthOf(result.failures, failures);
  if (failures) assert.include(result.failures[0], `${file} is a new file in T3's folders`);
  assert.deepEqual(result.claimed, claim ? [claim] : []);
  assert.equal(result.excused, claim ? 1 : 0);
});

it.each([
  { base: undefined, message: "upstreamBase is missing" },
  { base: "nope", message: "upstreamBase must be a full upstream commit ID" },
  { base: "a".repeat(40), message: "is not an ancestor of HEAD" },
])("refuses invalid upstreamBase: $message", ({ base, message }) => {
  assert.include(
    upstreamBaseProblem(base, () => false),
    message,
  );
});

it.live("reports both gates on real history, including an upstream sync", () =>
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kin-t3-gates-"));
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
      ),
      GIT_CONFIG_GLOBAL: NodeOS.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GITHUB_STEP_SUMMARY: NodePath.join(root, "summary.md"),
    };
    const git = (...args) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        {
          cwd: root,
          encoding: "utf8",
          env,
        },
      ).trim();
    const gate = () =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "kin-t3-gates.mjs"), "main"],
        {
          cwd: root,
          encoding: "utf8",
          env,
        },
      );
    const put = (file, content) => NodeFS.writeFileSync(NodePath.join(root, file), content);
    const config = (upstreamBase, owned = kinOwned) => {
      put("scripts/kin-t3-footprint.json", JSON.stringify({ upstreamBase, kinOwned: owned }));
      git("add", "--", "scripts/kin-t3-footprint.json");
    };
    try {
      git("init", "-q", "-b", "main");
      NodeFS.mkdirSync(NodePath.join(root, "apps/server/src/kin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(root, "scripts"));
      const deleted = "apps/server/src/deleted [file].ts";
      const fork = "apps/server/src/kin/local.ts";
      const moved = "apps/server/src/local.ts";
      put(t3, "original\n");
      put(deleted, "should not disappear\n");
      git("add", "--", t3, deleted);
      git("commit", "-qm", "Upstream base");
      const upstream = git("rev-parse", "HEAD");
      git("branch", "upstream");
      config(upstream);
      put(fork, "fork-owned code\n");
      git("add", "--", fork);
      git("commit", "-qm", "Fork base");

      git("switch", "-qc", "failing");
      put(t3, "rewritten\n");
      git("mv", "--", deleted, "apps/server/src/renamed.ts");
      git("mv", "--", fork, moved);
      git(
        "commit",
        "-qam",
        `A bad branch\n\nT3-file: ${t3}: too short\nT3-file: ${moved}: This trailer cannot excuse placement`,
      );
      const failed = gate();
      assert.equal(failed.status, 1, failed.stderr);
      assert.include(failed.stdout, `${deleted}: 0 → 1 lines`);
      assert.include(failed.stdout, `${t3}: 0 → 2 lines`);
      assert.include(failed.stdout, `${moved} is a new file in T3's folders`);
      assert.notInclude(failed.stdout, "apps/server/src/renamed.ts");
      assert.include(NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), failed.stdout);

      git("switch", "-q", "upstream");
      put(t3, "T3 changed its own code\n");
      const upstreamFile = "apps/server/src/new-upstream.ts";
      put(upstreamFile, "T3 added a file\n");
      git("add", "--", t3, upstreamFile);
      git("commit", "-qm", "New upstream work");
      const synced = git("rev-parse", "HEAD");
      git("switch", "-qc", "passing", "main");
      git(
        "merge",
        "--no-ff",
        "-qm",
        `Merge upstream\n\nSync-upstream: ${synced.slice(0, 10)}`,
        "upstream",
      );
      const stale = gate();
      assert.equal(stale.status, 1, stale.stderr);
      assert.include(stale.stdout, "must set upstreamBase to its second parent");

      git("mv", "--", fork, moved);
      config(synced, [...kinOwned, moved]);
      put(t3, "T3 changed its own code\nsmall hook\n");
      git("commit", "-qam", `Retain the hook\n\nT3-file: ${t3}: ${reason}`);
      const passed = gate();
      assert.equal(passed.status, 0, passed.stdout + passed.stderr);
      assert.include(passed.stdout, "Upstream sync: measuring changes after");
      assert.include(passed.stdout, "Excused T3 edits");
      assert.include(passed.stdout, `${t3}: 0 → 1 lines (+1) — ${reason}`);
      assert.include(passed.stdout, `New paths claimed as ours\n  ${moved}`);
      assert.notInclude(passed.stdout, upstreamFile);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);
