#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const configPath = "scripts/kin-t3-footprint.json";
const skipped = /(?:^\.repos\/|(?:^|\/)(?:routeTree\.gen\.ts|pnpm-lock\.yaml)$)/;
const gate1 = "T3 files: no new lines of ours";
const gate2 = "New files live in our folders";
const counted = (value, noun) => `${value} ${noun}${value === 1 ? "" : "s"}`;
const showPath = (path) => (/[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path);

const globPattern = (glob) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*)/)
      .map((part) =>
        part === "**/"
          ? "(?:.*/)?"
          : part === "**"
            ? ".*"
            : part === "*"
              ? "[^/]*"
              : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
    "s",
  );
const ownership = (patterns) => {
  const globs = patterns.map(globPattern);
  return (file) => globs.some((pattern) => pattern.test(file));
};

export function upstreamBaseProblem(upstreamBase, isAncestorOfHead) {
  if (upstreamBase === undefined) return `${configPath}: upstreamBase is missing.`;
  if (typeof upstreamBase !== "string" || !/^[0-9a-f]{40}$/.test(upstreamBase))
    return `${configPath}: upstreamBase must be a full upstream commit ID.`;
  if (!isAncestorOfHead(upstreamBase))
    return `${configPath}: upstreamBase ${upstreamBase} is not an ancestor of HEAD (or is missing from Git history).`;
}

export function footprintGate(rows, messages) {
  const reasons = new Map();
  for (const message of messages) {
    for (const [, file, reason] of message.matchAll(
      /^T3-file:[ \t]*([^\r\n]+?):[ \t]+([^\r\n]*)/gm,
    )) {
      if (reason.trim().length >= 15 && !reasons.has(file.trim()))
        reasons.set(file.trim(), reason.trim());
    }
  }
  const failures = [];
  const excused = [];
  let before = 0;
  let after = 0;
  for (const row of rows) {
    before += row.before;
    after += row.after;
    if (row.after <= row.before) continue;
    const path = showPath(row.file);
    const edit = `${path}: ${row.before} → ${row.after} lines (+${row.after - row.before})`;
    const reason = reasons.get(row.file);
    if (reason !== undefined) {
      excused.push(`${edit} — ${reason}`);
    } else {
      failures.push(
        `${edit}. Put the code in a file of ours and reach it through a hook (an import, one list entry, one call). A T3-file: ${path}: <why> commit line needs a reason of at least 15 characters.`,
      );
    }
  }
  return { failures, excused, before, after, touched: rows.length };
}

function suggestedPaths(file, patterns) {
  const parts = file.split("/");
  const scope = ["apps", "packages"].includes(parts[0]) ? parts.slice(0, 2).join("/") : parts[0];
  const scoped = patterns.filter((pattern) => pattern.startsWith(`${scope}/`));
  const proximity = (pattern) => {
    const index = parts.findIndex((part, index) => part !== pattern.split("/")[index]);
    return index === -1 ? parts.length : index;
  };
  return scoped
    .filter((pattern) => pattern.includes("*"))
    .sort((a, b) => proximity(b) - proximity(a))
    .concat(scoped.filter((pattern) => !pattern.includes("*")))
    .slice(0, 3);
}

export function newFilesGate(additions, kinOwned, previousOwned, isT3) {
  const isOurs = ownership(kinOwned);
  const wasOurs = ownership(previousOwned);
  const claimed = [...new Set(kinOwned)].filter((pattern) => !previousOwned.includes(pattern));
  const failures = [];
  let checked = 0;
  let excused = 0;
  for (const { file, from } of additions) {
    if (skipped.test(file) || (from !== undefined && isT3(from) && !wasOurs(from))) continue;
    checked++;
    if (isOurs(file)) {
      if (!wasOurs(file)) excused++;
      continue;
    }
    const suggestions = suggestedPaths(file, kinOwned);
    failures.push(
      `${showPath(file)} is a new file in T3's folders. Put it under one of our folders${suggestions.length ? ` (${suggestions.map(showPath).join(", ")})` : ""} or name it so a kinOwned pattern matches (for a test: <name>.kin.test.ts beside the file).`,
    );
  }
  return { failures, claimed, checked, excused };
}

function readConfig(git, commit) {
  if (!git("ls-tree", commit, "--", configPath))
    throw new Error(
      `${configPath} is missing at ${commit}; it must declare upstreamBase and kinOwned.`,
    );
  const text = git("show", `${commit}:${configPath}`);
  const config = JSON.parse(text);
  if (
    !Array.isArray(config?.kinOwned) ||
    !config.kinOwned.every((glob) => typeof glob === "string")
  )
    throw new Error(`${configPath}: kinOwned must be an array of path patterns.`);
  return config;
}

function gitBatches(files, read) {
  let batch = [];
  let bytes = 0;
  for (const file of files) {
    if (bytes >= 60_000) {
      read(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += Buffer.byteLength(file) + 1;
  }
  if (batch.length > 0) read(batch);
}

function check(baseRef) {
  const gitArgs = (args) => ["--literal-pathspecs", ...args];
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", gitArgs(args), {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  const isAncestor = (from, to) =>
    NodeChildProcess.spawnSync("git", gitArgs(["merge-base", "--is-ancestor", from, to])).status ===
    0;
  const base = git("rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`).trim();
  const mergeBase = git("merge-base", base, "HEAD").trim();
  const { upstreamBase, kinOwned } = readConfig(git, "HEAD");
  const invalid = upstreamBaseProblem(upstreamBase, (from) => isAncestor(from, "HEAD"));
  if (invalid !== undefined) throw new Error(invalid);
  const previous = readConfig(git, mergeBase);
  const split = (value) => (value.endsWith("\0") ? value.slice(0, -1).split("\0") : []);
  const records = split(
    git("log", "--topo-order", "-z", "--format=%H%x00%P%x00%B", `${mergeBase}..HEAD`),
  );
  const messages = [];
  let sync;
  for (let i = 0; i < records.length; i += 3) {
    const [sha, parents, message] = records.slice(i, i + 3);
    messages.push(message);
    const [, upstream, ...others] = parents.split(" ");
    if (!sync && upstream && /^Sync-upstream:/m.test(message)) {
      if (others.length || upstreamBase !== upstream)
        throw new Error(
          `${configPath}: Sync-upstream merge ${sha} must have two parents and this PR must set upstreamBase to its second parent (${upstream}).`,
        );
      sync = sha;
    }
  }
  if (previous.upstreamBase !== undefined && previous.upstreamBase !== upstreamBase) {
    if (!sync || !isAncestor(previous.upstreamBase, upstreamBase))
      throw new Error(`${configPath}: upstreamBase can only advance in a Sync-upstream merge PR.`);
  } else if (sync && previous.upstreamBase === upstreamBase) {
    throw new Error(`${configPath}: a Sync-upstream merge PR must advance upstreamBase.`);
  }

  const from = sync ?? mergeBase;
  const diff = (...args) => git("diff", "--no-ext-diff", "--no-textconv", ...args);
  const status = split(diff("--name-status", "-z", "--find-renames=50%", from, "HEAD", "--"));
  const touched = [];
  const additions = [];
  for (let i = 0; i < status.length;) {
    const kind = status[i++];
    const file = status[i++];
    touched.push(file);
    if (kind.startsWith("R")) {
      const to = status[i++];
      touched.push(to);
      additions.push({ from: file, file: to });
    } else if (kind === "A") {
      additions.push({ file });
    }
  }

  const isOurs = ownership(kinOwned);
  const candidates = touched.filter((file) => !skipped.test(file) && !isOurs(file));
  const upstreamPaths = new Set();
  gitBatches(candidates, (batch) => {
    for (const file of split(
      git("ls-tree", "-r", "--name-only", "-z", upstreamBase, "--", ...batch),
    ))
      upstreamPaths.add(file);
  });
  const isT3 = (file) => upstreamPaths.has(file) && !skipped.test(file) && !isOurs(file);
  const t3Paths = candidates.filter(isT3);
  const numstat = (commit) => {
    const counts = new Map();
    gitBatches(t3Paths, (batch) => {
      for (const row of split(
        diff("--numstat", "-z", "--no-renames", upstreamBase, commit, "--", ...batch),
      )) {
        const [, added, deleted, file] = /^([^\t]+)\t([^\t]+)\t(.*)$/s.exec(row);
        counts.set(file, (Number(added) || 0) + (Number(deleted) || 0));
      }
    });
    return counts;
  };
  const before = numstat(from);
  const after = numstat("HEAD");
  const footprint = footprintGate(
    t3Paths.map((file) => ({ file, before: before.get(file) ?? 0, after: after.get(file) ?? 0 })),
    messages,
  );
  const placement = newFilesGate(additions, kinOwned, previous.kinOwned, isT3);
  const totals = `${counted(footprint.touched, "T3 file")} touched; footprint ${footprint.before} → ${footprint.after} lines`;
  const output = [
    `${gate1}: ${footprint.failures.length ? "FAIL" : "PASS"}`,
    ...(sync ? [`  Upstream sync: measuring changes after ${sync} against ${upstreamBase}.`] : []),
    ...footprint.failures.map((failure) => `  ${failure}`),
    ...(footprint.excused.length
      ? ["Excused T3 edits", ...footprint.excused.map((edit) => `  ${edit}`)]
      : []),
    `  Total: ${totals}; ${footprint.excused.length} excuses.`,
    "",
    `${gate2}: ${placement.failures.length ? "FAIL" : "PASS"}`,
    ...placement.failures.map((failure) => `  ${failure}`),
    ...(placement.claimed.length
      ? [
          "New paths claimed as ours",
          ...placement.claimed.map((pattern) => `  ${showPath(pattern)}`),
        ]
      : []),
    `  Total: ${totals}; ${counted(placement.checked, "new path")} checked; ${counted(placement.excused, "excuse")}.`,
  ].join("\n");
  return { output, ok: !footprint.failures.length && !placement.failures.length };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  let result;
  try {
    if (process.argv.length !== 3)
      throw new Error("Usage: node scripts/kin-t3-gates.mjs <base-ref>");
    result = check(process.argv[2]);
  } catch (error) {
    result = { output: `${gate1}: FAIL\n  ${error.message}\n\n${gate2}: NOT RUN`, ok: false };
  }
  console.log(result.output);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const fence = "`".repeat(
      [...result.output.matchAll(/`+/g)].reduce(
        (longest, [run]) => Math.max(longest, run.length),
        2,
      ) + 1,
    );
    NodeFS.appendFileSync(summary, `${fence}text\n${result.output}\n${fence}\n`);
  }
  if (!result.ok) process.exitCode = 1;
}
