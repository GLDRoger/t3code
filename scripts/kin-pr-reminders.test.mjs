import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import { neutralFindings, remindersFor, upstreamBaseProblem } from "./kin-pr-reminders.mjs";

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
const dependency = "dependency-change";
const external = "external-reference";
const repository = "fixture/avalon-flow";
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
      changes: [".repos/lib/README.md", "apps/web/src/routeTree.gen.ts"].map((file) =>
        change(file, "A"),
      ),
    },
    [],
  ],
  ["lockfile change", { changes: [change("pnpm-lock.yaml")] }, [dependency]],
  ["workspace change", { changes: [change("pnpm-workspace.yaml")] }, [dependency]],
  ["root patch change", { changes: [change("patches/demo.patch")] }, [dependency]],
  ["nested patch folder", { changes: [change("apps/server/patches/demo.patch")] }, []],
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

it.each([
  ["external issue URL", "See https://github.com/other/repo/issues/12.", true],
  ["external shorthand", "See other/repo#12.", true],
  ["our own pull request", "See https://github.com/FIXTURE/Avalon-Flow/pull/12.", false],
  ["our own shorthand", "See fixture/Avalon-Flow#12.", false],
  ["bare number", "See #12.", false],
  ["inline code reference", "See `other/repo#12`.", false],
  ["reference beside inline code", "See `fixture text` and other/repo#12.", true, "other/repo#12"],
  ["fenced URL", "```md\nhttps://github.com/other/repo/pull/12\n```", false],
  ["tilde fence", "  ~~~~text\nother/repo#12\n  ~~~~~", false],
  ["GitHub attachment", "https://github.com/user-attachments/assets/12", false],
  ["quoted fence", "> ```\n> https://github.com/other/repo/pull/12\n> ```", false],
  ["other GitHub URL", "https://github.com/other/repo/commit/12", false],
])("%s fires external-reference: %s", (_title, body, fires, reference) => {
  const result = run({ pr: { body, repository } });
  expect(result.reminders).toEqual(fires ? [{ label: external, bypassed: false }] : []);
  if (fires) {
    expect(result.output).toContain("PR body:");
    expect(result.output).toContain(reference ?? body.slice(4, -1));
  }
});

it("acknowledges all five without hiding the findings", () => {
  const result = run({
    changes: [change(screen), change(known), change("pnpm-lock.yaml")],
    after: new Map([
      [screen, 1],
      [known, 7],
    ]),
    pr: { body: "other/repo#12", labels: ["reminders-acknowledged"], repository },
  });
  expect(result.ok).toBe(true);
  expect(result.reminders).toEqual(
    [t3, grew, screenshots, dependency, external].map((label) => ({ label, bypassed: true })),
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
  ["Dependency change: vetted for our code", true],
  ["Dependency change:   \nreason on the next line", false],
  ["Not a reason: Dependency change: text", false],
])("dependency explanation %j bypasses: %s", (body, bypassed) => {
  const result = run({ changes: [change("pnpm-lock.yaml")], pr: { body } });
  expect(result.reminders).toEqual([{ label: dependency, bypassed }]);
  expect(result.ok).toBe(bypassed);
});

const vendor = "vendor-named";
const region = "region-baked";
const model = "model-text-unmeasured";
const tool = "apps/server/src/kin/work/mcp/tools.ts";
const instructions = "apps/server/src/kin/lead/instructions.ts";
const neutralConfig = JSON.parse(
  NodeFS.readFileSync(new URL("./kin-t3-footprint.json", import.meta.url), "utf8"),
).neutralReminders;
const diffSource = (after, before = "") => ({
  before,
  after,
  removed: before ? before.split("\n").map((_, index) => index + 1) : [],
  added: after ? after.split("\n").map((_, index) => index + 1) : [],
});

it.each([
  ["a gained vendor", ours, diffSource('const call = "Claude"'), [vendor], "claude (+1)"],
  [
    "a gained model ID",
    ours,
    diffSource('const call = "gpt-6.2-demo"'),
    [vendor],
    "gpt-6.2-demo (+1)",
  ],
  [
    "another occurrence of a vendor",
    ours,
    diffSource('"Claude Claude"', '"claude"'),
    [vendor],
    "claude (+1)",
  ],
  ["a moved vendor", ours, diffSource('\nconst next = "claude"', 'const prior = "Claude"'), []],
  ["a deleted vendor", ours, diffSource("", 'const call = "Claude"'), []],
  [
    "vendor in adapter",
    "apps/server/src/kin/lead/turn/providers/example.ts",
    diffSource('"Claude"'),
    [],
  ],
  [
    "vendor in mail adapter",
    "apps/server/src/kin/connections/Google.ts",
    diffSource('"Gmail"'),
    [],
  ],
  ["vendor in test", "apps/server/src/kin/example.test.ts", diffSource('"Claude"'), []],
  ["vendor in upstream", outside, diffSource('"Claude"'), []],
  ["vendor in comments", ours, diffSource("// Claude\n/*\nOpenAI\n*/"), []],
  ["unquoted ambiguous vendor", ours, diffSource("cursor.connectionId; gmail;"), []],
  ["quoted ambiguous vendor", ours, diffSource("const kind = `Cursor`"), [vendor], "cursor (+1)"],
  ["mail name in a quote", ours, diffSource('const name = "Use Gmail"'), [vendor], "gmail (+1)"],
  [
    "vendor literal comparison",
    ours,
    diffSource('provider.driver === "claudeAgent"'),
    [vendor],
    "claudeagent (+1)",
  ],
  [
    "vendor comparison counted once",
    ours,
    diffSource('provider.driver === "cursor"'),
    [vendor],
    "cursor (+1)",
  ],
  ["comparison with an unrelated literal", ours, diffSource('kind === "active"'), []],
  ["region gain", ours, diffSource('const currency = "INR"'), [region], "INR (+1)"],
  ["currency symbol gain", ours, diffSource('const amount = "£2"'), [region], "£ (+1)"],
  [
    "region gain counts independent terms",
    ours,
    diffSource('"USD"', '"INR"'),
    [region],
    "USD (+1)",
  ],
  ["region moves", ours, diffSource('\nconst next = "GST"', 'const prior = "GST"'), []],
  ["region in comment", ours, diffSource("// INR\n/* India */"), []],
  ["region in region module", "apps/server/src/kin/work/region.ts", diffSource('"INR"'), []],
  ["region in fixture", "apps/server/src/kin/__fixtures__/demo.ts", diffSource('"INR"'), []],
  ["region in story", "apps/server/src/kin/demo.story.tsx", diffSource('"INR"'), []],
  [
    "region and vendor in translation",
    "apps/server/src/kin/i18n/translations/en.ts",
    diffSource('"INR Claude"'),
    [],
  ],
  ["region and vendor in docs", "apps/server/src/kin/demo.md", diffSource('"INR Claude"'), []],
  ["tool description", tool, diffSource('description: "Read work",'), [model]],
  ["tool description removal", tool, diffSource("", 'description: "Read work",'), [model]],
  [
    "multiline description",
    tool,
    {
      before: 'description:\n  "Read work",',
      after: 'description:\n  "Read open work",',
      removed: [2],
      added: [2],
    },
    [model],
  ],
  [
    "tool required fields",
    "apps/server/src/kin/connections/MailTools.ts",
    diffSource('required: ["body"]'),
    [model],
  ],
  [
    "multiline required list",
    tool,
    {
      before: 'required: [\n  "name",\n]',
      after: 'required: [\n  "title",\n]',
      removed: [2],
      added: [2],
    },
    [model],
  ],
  [
    "agent instructions",
    instructions,
    {
      before: "const instructions = `Start here.\nRead.\n`",
      after: "const instructions = `Start here.\nRead first.\n`",
      removed: [2],
      added: [2],
    },
    [model],
  ],
  ["tool description in ordinary feature code", ours, diffSource('description: "Read work"'), []],
  [
    "tool description in test",
    "apps/server/src/kin/work/mcp/tools.test.ts",
    diffSource('description: "Read work"'),
    [],
  ],
  ["tool description in comment", tool, diffSource('// description: "Read work"'), []],
  ["other field in tool code", tool, diffSource("limit: 4"), []],
])("%s", (_title, file, sides, fired, info) => {
  const result = run({
    changes: [change(file)],
    pr: { body: "" },
    neutral: new Map([
      [file, neutralFindings({ ...config, neutralReminders: neutralConfig }, file, sides)],
    ]),
  });
  expect(result.reminders.map(({ label }) => label)).toEqual(fired);
  expect(result.ok).toBe(fired.length === 0);
  if (info) expect(result.output).toContain(`${file}: ${info}`);
});

it.each([
  ["Vendor name: a display name", [], [vendor]],
  ["Region: a sample input", [], [region]],
  ["Eval comparison: no cases regressed", [], [model]],
  ["Vendor name:  \nRegion:  \nEval comparison:  \nnext line", [], []],
  ["", ["reminders-acknowledged"], [vendor, region, model]],
])("bypasses only the explained reminders: %j", (body, labels, bypassed) => {
  const input = {
    changes: [change(tool)],
    neutral: new Map([
      [
        tool,
        neutralFindings(
          { ...config, neutralReminders: neutralConfig },
          tool,
          diffSource('description: "Claude INR",'),
        ),
      ],
    ]),
  };
  const result = run({ ...input, pr: { body, labels } });
  expect(result.reminders).toEqual(
    [vendor, region, model].map((label) => ({
      label,
      bypassed: bypassed.includes(label),
    })),
  );
  expect(result.ok).toBe(bypassed.length === 3);
});

it("prints model text as an informational note locally", () => {
  const result = run({
    changes: [change(tool)],
    neutral: new Map([
      [
        tool,
        neutralFindings(
          { ...config, neutralReminders: neutralConfig },
          tool,
          diffSource('description: "Read work"'),
        ),
      ],
    ]),
  });
  expect(result.reminders).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.output).toContain("add Eval comparison:");
  expect(result.output).toContain(tool);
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
  const commit = (message, ...args) => {
    git("add", "apps", "scripts", "pnpm-lock.yaml");
    git("commit", "-m", message, ...args);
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
    write(
      policy,
      JSON.stringify({ ...config, upstreamBase, knownT3Files, neutralReminders: neutralConfig }),
    );
  try {
    git("init", "-b", "fork");
    git("config", "user.name", "Fixture Bot");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "commit.gpgSign", "false");
    git("config", "core.hooksPath", "/dev/null");
    git("remote", "add", "mine", "git@github.com:fixture/avalon-flow.git");
    write(clean, "upstream\n");
    write(known, "upstream\n");
    write(screen, "upstream\n");
    write(policy, "{}");
    write("pnpm-lock.yaml", "upstream lock\n");
    const manifest = "apps/server/src/kin/tools/package.json";
    const writeManifest = (fields) => write(manifest, JSON.stringify(fields));
    writeManifest({ dependencies: { demo: "1", removed: "1" } });
    const upstream = commit("Upstream baseline other/repo#10");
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
    const unusual = "apps/server/src/kin/a b\twork.ts";
    write(unusual, 'const display = "Claude INR";\n');
    write(tool, 'description: "Read work",\n');
    const head = commit("PR changes other/repo#12 and fixture/avalon-flow#13");
    write("pr.json", JSON.stringify({ headRefOid: head, body: "", labels: [] }));
    git("switch", "base");
    const rejected = cli(base, "pr.json", "result.json");
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toContain(clean);
    expect(rejected.stdout).toContain(screen);
    expect(rejected.stdout).toContain(JSON.stringify(unusual) + ": claude (+1)");
    expect(rejected.stdout).toContain(JSON.stringify(unusual) + ": INR (+1)");
    expect(rejected.stdout).toContain(tool);
    expect(rejected.stdout).toContain(`commit ${head.slice(0, 12)}: other/repo#12`);
    expect(rejected.stdout).not.toContain("fixture/avalon-flow#13");
    expect(rejected.stdout).not.toContain("other/repo#10");
    expect(rejected.stdout).toContain("the backlink already exists once pushed");
    expect(JSON.parse(NodeFS.readFileSync(NodePath.join(cwd, "result.json"), "utf8"))).toEqual(
      [t3, grew, screenshots, external, vendor, region, model].map((label) => ({
        label,
        bypassed: false,
      })),
    );
    expect(NodeFS.readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("Fix:");
    write(
      "pr.json",
      JSON.stringify({ headRefOid: head, body: "", labels: ["reminders-acknowledged"] }),
    );
    expect(cli(base, "pr.json", "result.json").status).toBe(0);

    const ownedManifest = "apps/server/src/kin/package.json";
    const manyNames = Array.from(
      { length: 23 },
      (_, i) => `extra-${i.toString().padStart(2, "0")}`,
    );
    for (const [title, fields, owned, expected] of [
      [
        "scripts only (with reordered dependencies)",
        { scripts: { test: "echo ok" }, dependencies: { removed: "1", demo: "1" } },
        { name: "fixture", devDependencies: {}, catalogs: { empty: {} } },
        [],
      ],
      [
        "dependency version and nested adjustments",
        {
          dependencies: { demo: "2", added: "1" },
          pnpm: { overrides: { "pnpm-demo": "2" } },
          catalogs: { tools: { "catalog-demo": "1" } },
        },
        { optionalDependencies: { "owned-demo": "1" } },
        ["added", "catalog-demo", "demo", "pnpm-demo", "removed", "owned-demo"],
      ],
      [
        "many dependencies",
        {
          dependencies: {
            demo: "1",
            removed: "1",
            ...Object.fromEntries(manyNames.map((name) => [name, "1"])),
          },
        },
        { name: "fixture" },
        [...manyNames.slice(0, 20), "and 3 more"],
      ],
    ]) {
      git("switch", "--detach", base);
      writeManifest(fields);
      write(ownedManifest, JSON.stringify(owned));
      commit(title);
      const result = cli(base);
      expect(result.status).toBe(expected.length ? 1 : 0);
      if (expected.length) {
        expect(result.stdout).toContain(dependency);
        expect(result.stdout).toContain(manifest);
        for (const name of expected) expect(result.stdout).toContain(name);
      }
      if (title === "many dependencies") expect(result.stdout).not.toContain(manyNames[20]);
    }
    write(
      "pr.json",
      JSON.stringify({
        repository: { full_name: "event/flow" },
        pull_request: { head: { sha: base }, body: "event/flow#12 and fixture/avalon-flow#13" },
      }),
    );
    const event = cli(base, "pr.json");
    expect(event.stdout).toContain("PR body: fixture/avalon-flow#13");
    expect(event.stdout).not.toContain("event/flow#12");
    git("remote", "rename", "mine", "origin");
    git("switch", "--detach", base);
    commit("Our own issue fixture/avalon-flow#15", "--allow-empty");
    expect(cli(base).stdout).not.toContain(external);
    commit("External issue other/repo#16", "--allow-empty");
    expect(cli(base).stdout).toContain(external);
    git("remote", "remove", "origin");
    expect(cli(base).stdout).not.toContain(external);
    git("remote", "add", "mine", "git@github.com:fixture/avalon-flow.git");
    git("switch", "-c", "new-upstream", upstream);
    write("apps/web/src/UpstreamOnly.tsx", "new upstream screen\n");
    write("pnpm-lock.yaml", "synced lock\n");
    writeManifest({ dependencies: { demo: "2" } });
    write(tool, 'description: "Gemini GBP",\n');
    const nextUpstream = commit("Upstream screen and dependencies other/repo#14");
    git("switch", "base");
    git(
      "merge",
      "--no-ff",
      "new-upstream",
      "-m",
      "Upstream sync other/repo#15",
      "-m",
      "Sync-upstream: fixture",
    );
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
    expect(passed.stdout).not.toContain(dependency);
    expect(passed.stdout).not.toContain(external);
    for (const label of [vendor, region, model]) expect(passed.stdout).not.toContain(label);
    expect(passed.stdout).not.toContain("changes model-facing text");
    writeManifest({ dependencies: { demo: "3" } });
    write(clean, "upstream\npost-sync fork hook\n");
    write(tool, 'description: "Gemini GBP and Claude USD",\n');
    const afterSync = commit("First fork change after sync");
    write("pr.json", JSON.stringify({ headRefOid: afterSync, body: "", labels: [] }));
    expect(cli(base).stdout).toContain(t3);
    const postSync = cli(base, "pr.json");
    expect(postSync.stdout).toContain(dependency);
    expect(postSync.stdout).toContain(`${manifest}: demo`);
    expect(postSync.status).toBe(1);
    for (const label of [vendor, region, model]) expect(postSync.stdout).toContain(label);
    expect(postSync.stdout).toContain("claude (+1)");
    expect(postSync.stdout).toContain("USD (+1)");
    expect(postSync.stdout).not.toContain("gemini (+1)");
    expect(postSync.stdout).not.toContain("GBP (+1)");
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});
