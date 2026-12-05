import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { remindersFor, upstreamBaseProblem } from "./kin-pr-reminders.mjs";

const clean = "apps/server/src/clean.ts";
const known = "apps/server/src/known.ts";
const ours = "apps/server/src/kin/ours.ts";
const outside = "apps/server/src/outside.ts";
const screen = "apps/web/src/Screen.tsx";
const config = {
  kinOwned: ["apps/server/src/kin/**", "**/*.kin.test.ts", "scripts/kin*"],
  knownT3Files: [known],
};
const change = (file, status = "M") => ({ file, status });
const t3 = "t3-file-new";
const grew = "t3-file-grew";
const screenshots = "needs-screenshots";
const run = (overrides) =>
  remindersFor({
    changes: [],
    upstreamFiles: new Set([clean, known, screen]),
    before: new Map([[known, 1]]),
    after: new Map([
      [known, 4],
      [clean, 1],
      [screen, 1],
    ]),
    config,
    knownAtBase: new Set(config.knownT3Files),
    ...overrides,
  });

it.each([
  ["a small hook in a known file", { changes: [change(known)] }, []],
  ["exactly five lines", { changes: [change(known)], after: new Map([[known, 6]]) }, []],
  [
    "known file grows by six",
    { changes: [change(known)], after: new Map([[known, 7]]) },
    [grew],
    "1 -> 7 (+6 lines)",
  ],
  [
    "known file shrinks",
    { changes: [change(known)], after: new Map([[known, 0]]) },
    [],
    "T3 footprint shrank by 1 line",
  ],
  ["first line in T3", { changes: [change(clean)] }, [t3]],
  [
    "explicit exception",
    {
      changes: [change(clean)],
      after: new Map([[clean, 50]]),
      config: { ...config, knownT3Files: [clean] },
    },
    [],
  ],
  [
    "existing but absent from known",
    { changes: [change(clean)], before: new Map([[clean, 2]]) },
    [],
  ],
  ["T3 deletion without text lines", { changes: [change(clean, "D")], after: new Map() }, [t3]],
  ["known T3 deletion", { changes: [change(known, "D")] }, []],
  ["new unowned file", { changes: [change(outside, "A")] }, [t3]],
  ["new owned file", { changes: [change(ours, "A")] }, []],
  ["test beside T3 code", { changes: [change("apps/server/src/clean.kin.test.ts", "A")] }, []],
  [
    "claimed path",
    { changes: [change(outside, "A")], config: { ...config, kinOwned: [outside] } },
    [],
  ],
  ["rename out of our folder", { changes: [change(ours, "D"), change(outside, "A")] }, [t3]],
  [
    "skipped files",
    {
      changes: ["pnpm-lock.yaml", ".repos/lib/README.md", "apps/web/src/routeTree.gen.ts"].map(
        (file) => change(file, "A"),
      ),
    },
    [],
  ],
  [
    "local visual note",
    { changes: [change("apps/web/src/Look.tsx")] },
    [],
    "the pull request needs before-and-after screenshots",
  ],
  [
    "PR without a picture",
    { changes: [change("apps/web/src/Look.tsx")], pr: { body: "" } },
    [screenshots],
  ],
  ["PR CSS", { changes: [change("apps/mobile/src/Look.css")], pr: { body: "" } }, [screenshots]],
  [
    "PR shipped asset",
    { changes: [change("apps/mobile/assets/link-icons/github.png")], pr: { body: "" } },
    [screenshots],
  ],
  [
    "PR translations",
    { changes: [change("apps/desktop/src/i18n/en.ts")], pr: { body: "" } },
    [screenshots],
  ],
  [
    "PR public artwork",
    { changes: [change("apps/marketing/public/hero.svg")], pr: { body: "" } },
    [screenshots],
  ],
  [
    "PR shared UI assets",
    {
      changes: [change("packages/client-runtime/src/ui/assets/avatar.png", "D")],
      pr: { body: "" },
    },
    [screenshots],
  ],
  [
    "only tests, stories, and TS logic",
    {
      changes: [
        "Look.test.tsx",
        "Look.browser.test.tsx",
        "Look.stories.tsx",
        "router.ts",
        "__tests__/Fixture.tsx",
      ].map((path) => change(`apps/web/src/${path}`)),
      pr: { body: "" },
    },
    [],
  ],
])("%s", (_label, input, fired, info) => {
  const result = run(input);
  expect(result.reminders.map(({ label }) => label)).toEqual(fired);
  expect(result.ok).toBe(fired.length === 0);
  if (info) expect(result.output).toContain(info);
});

it.each([
  ["Markdown image", { body: "![after](./after.png)" }],
  ["HTML image", { body: '<img src="after">' }],
  ["HTML video", { body: '<video src="work">' }],
  ["GitHub attachment", { body: "https://github.com/user-attachments/assets/example-id" }],
  ["legacy GitHub upload", { body: "https://github.com/example/repo/assets/123/example-id" }],
  ["recording URL", { body: "[after](https://media.example.invalid/clip.WEBM?download=1)" }],
  ["refactor explanation", { body: "Summary\n\nNo visual change: refactor only" }],
  ["refactor label", { body: "", labels: ["no-visual-change"] }],
])("does not flag visual work with %s", (_label, pr) => {
  const result = run({ changes: [change("apps/web/src/Look.tsx")], pr });
  expect(result.reminders).toEqual([]);
  expect(result.ok).toBe(true);
});

it.each(["[docs](https://example.invalid/foo.png/page)", "No visual change:   \n\njust text"])(
  "does not count %s as visual evidence or a bypass",
  (body) => {
    const result = run({ changes: [change("apps/web/src/Look.tsx")], pr: { body } });
    expect(result.reminders).toEqual([{ label: screenshots, bypassed: false }]);
  },
);

it("acknowledges all three without hiding the findings", () => {
  const result = run({
    changes: [change(screen), change(known)],
    after: new Map([
      [screen, 1],
      [known, 7],
    ]),
    pr: { body: "", labels: ["reminders-acknowledged"] },
  });
  expect(result.ok).toBe(true);
  expect(result.reminders).toEqual(
    [t3, grew, screenshots].map((label) => ({ label, bypassed: true })),
  );
  for (const { label } of result.reminders)
    expect(result.output).toContain(`acknowledged: ${label}`);
});

it("accepts a growth explanation without clearing the growth label or acknowledging new territory", () => {
  const result = run({
    changes: [change(known), change(outside, "A")],
    after: new Map([[known, 7]]),
    pr: { body: "T3 growth: shared entry point needs to own the adapter" },
  });
  expect(result.reminders).toEqual([
    { label: t3, bypassed: false },
    { label: grew, bypassed: true },
  ]);
  expect(result.ok).toBe(false);
});

it.each([
  [undefined, "upstreamBase is missing"],
  ["abc", "must be a full upstream commit ID"],
  ["a".repeat(40), "is not an ancestor of HEAD"],
])("rejects an invalid upstream base (%s)", (ref, problem) => {
  expect(upstreamBaseProblem(ref, () => false)).toContain(problem);
});

it("checks actual revisions, writes JSON and rebases a marked upstream sync", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kin-pr-reminders-"));
  const env = { ...process.env, GITHUB_STEP_SUMMARY: NodePath.join(cwd, "summary") };
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path, value) => {
    const file = NodePath.join(cwd, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, value);
  };
  const commit = (message) => {
    git("add", "apps", "scripts");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const cli = (...args) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("./kin-pr-reminders.mjs", import.meta.url)), ...args],
      {
        cwd,
        env,
        encoding: "utf8",
      },
    );
  const policy = "scripts/kin-t3-footprint.json";
  const writeConfig = (upstreamBase, knownT3Files) =>
    write(policy, JSON.stringify({ ...config, upstreamBase, knownT3Files }));
  try {
    git("init", "-b", "fork");
    git("config", "user.name", "Fixture Bot");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgSign", "false");
    git("config", "core.hooksPath", "/dev/null");
    write(clean, "upstream\n");
    write(known, "upstream\n");
    write(screen, "upstream\n");
    write(policy, "{}");
    const upstream = commit("Upstream baseline");
    writeConfig(upstream, []);
    write(known, "upstream\nfork hook\n");
    write(ours, "fork\n");
    const seed = commit("Fork baseline");
    expect(cli("--write-known", seed).status).toBe(0);
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(cwd, policy), "utf8")).knownT3Files,
    ).toEqual([known]);
    const base = commit("Commit known list");
    git("branch", "base");
    write(screen, "upstream\nfork hook\n");
    write(known, "upstream\nfork hook\nplus\none\ntwo\nthree\nfour\nfive\n");
    git("mv", ours, outside);
    git("rm", clean);
    const head = commit("PR changes");
    write("pr.json", JSON.stringify({ headRefOid: head, body: "", labels: [] }));
    git("switch", "base");
    const rejected = cli(base, "pr.json", "result.json");
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toContain(clean);
    expect(rejected.stdout).toContain(screen);
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(cwd, "result.json"), "utf8"))).toEqual(
      [t3, grew, screenshots].map((label) => ({ label, bypassed: false })),
    );
    expect(NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("Fix:");
    write(
      "pr.json",
      JSON.stringify({ headRefOid: head, body: "", labels: ["reminders-acknowledged"] }),
    );
    expect(cli(base, "pr.json", "result.json").status).toBe(0);

    git("switch", "-c", "new-upstream", upstream);
    write("apps/web/src/UpstreamOnly.tsx", "new upstream screen\n");
    const nextUpstream = commit("Upstream screen");
    git("switch", "base");
    git("merge", "--no-ff", "new-upstream", "-m", "Upstream sync", "-m", "Sync-upstream: fixture");
    const missing = cli(base);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("must advance upstreamBase to its second parent");
    writeConfig(nextUpstream, []);
    expect(cli("--write-known").status).toBe(0);
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(cwd, policy), "utf8")).knownT3Files,
    ).toEqual([known]);
    commit("Record upstream baseline");
    const passed = cli(base);
    expect(passed.status).toBe(0);
    expect(passed.stdout).not.toContain("needs before-and-after screenshots");
    write(clean, "upstream\npost-sync fork hook\n");
    commit("First fork change after sync");
    expect(cli(base).stdout).toContain(t3);
    expect(cli(base).status).toBe(1);
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});
