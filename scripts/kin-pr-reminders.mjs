#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const configPath = "scripts/kin-t3-footprint.json";
const skipped = /(?:^\.repos\/|(?:^|\/)(?:routeTree\.gen\.ts|pnpm-lock\.yaml)$)/;
const showPath = (file) => (/[\x00-\x1f\x7f]/.test(file) ? JSON.stringify(file) : file);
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

const visualRoot =
  /^(?:apps\/(?:web|mobile|desktop)\/(?:src|assets|public)|apps\/marketing|packages\/client-runtime\/src)\//;
const nonProduct =
  /(?:^|\/)(?:__tests__|tests?|__fixtures__|fixtures|testkit|__stories__)\/|\.(?:test|spec|testkit|fixture|stories|story)\./;
const visualFile = /\.(?:tsx|css)$|\/(?:i18n|assets|public)\//;
const hasMedia = (body) =>
  /!\[[^\]\n]*\]\s*(?:\([^\n)]+\)|\[[^\]\n]*\])|<(?:img|video)\b/i.test(body) ||
  /https?:\/\/github\.com\/(?:user-attachments\/assets\/|[^/\s]+\/[^/\s]+\/assets\/)[^\s<>)]+/i.test(
    body,
  ) ||
  /(?:https?:\/\/|\]\(<?)[^\s<>)]+\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|mov|webm|m4v|ogv)(?=$|[?#\s<>)])/im.test(
    body,
  );

const T3_GROWTH_LIMIT = 5;

const dependencyPath = /(?:^|\/)(?:pnpm-lock|pnpm-workspace)\.yaml$|^patches\//;
const packageManifest = /(?:^|\/)package\.json$/;
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
  "catalog",
];
const packageMaps = (manifest) => ({
  ...Object.fromEntries(dependencyFields.map((field) => [field, manifest[field] ?? {}])),
  ...Object.fromEntries(
    Object.entries(manifest.catalogs ?? {}).map(([name, packages]) => [
      `catalogs.${name}`,
      packages,
    ]),
  ),
  "pnpm.overrides": manifest.pnpm?.overrides ?? {},
  "pnpm.packageExtensions": manifest.pnpm?.packageExtensions ?? {},
  "pnpm.patchedDependencies": manifest.pnpm?.patchedDependencies ?? {},
});
const keysOfBoth = (left, right) => new Set([...Object.keys(left), ...Object.keys(right)]);
const ownValue = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

function dependencyChange(file, status, ours, readManifest) {
  if (dependencyPath.test(file)) return showPath(file);
  if (!packageManifest.test(file)) return;
  const before = status === "A" ? {} : readManifest("before", file);
  const after = status === "D" ? {} : readManifest("after", file);
  const previous = packageMaps(before);
  const current = packageMaps(after);
  const packages = new Set();
  for (const field of keysOfBoth(previous, current)) {
    const left = previous[field] ?? {};
    const right = current[field] ?? {};
    for (const name of keysOfBoth(left, right)) {
      if (!NodeUtil.isDeepStrictEqual(ownValue(left, name), ownValue(right, name)))
        packages.add(name);
    }
  }
  if (!packages.size) {
    if (status === "A" && ours(file)) return;
    const changedSettings = [...dependencyFields, "catalogs", "pnpm"].some(
      (field) => !NodeUtil.isDeepStrictEqual(before[field] ?? {}, after[field] ?? {}),
    );
    return changedSettings ? showPath(file) : undefined;
  }
  const names = [...packages].sort().slice(0, 20).map(showPath);
  if (packages.size > 20) names.push(`and ${packages.size - 20} more`);
  return `${showPath(file)}: ${names.join(", ")}`;
}

const externalReference =
  /(?<![\w./@-])(?:(?:https?:\/\/)?github\.com\/([\w-]+\/[\w.-]+)\/(?:issues|pull|discussions)\/\d+|([\w-]+\/[\w.-]+)#\d+)(?!\w)/gi;

function otherRepositoryReferences(text, repository) {
  const matches = new Set();
  const ownRepository = repository?.toLowerCase();
  let fence;
  for (const line of text.split(/\r?\n/)) {
    const [, quote, content] = /^((?: {0,3}>[ \t]?)*)(.*)$/s.exec(line);
    const quoteDepth = quote.replace(/[^>]/g, "").length;
    if (fence && quoteDepth < fence.quoteDepth) fence = undefined;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (fence) {
      if (
        marker &&
        quoteDepth === fence.quoteDepth &&
        marker[1][0] === fence.run[0] &&
        marker[1].length >= fence.run.length &&
        !marker[2].trim()
      )
        fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = { run: marker[1], quoteDepth };
      continue;
    }
    const prose = line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, " ");
    for (const [match, url, shorthand] of prose.matchAll(externalReference)) {
      if ((url ?? shorthand).toLowerCase() !== ownRepository) matches.add(match);
    }
  }
  return matches;
}

const codeFile = /\.(?:ts|tsx|mjs|js)$/;
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const alternatives = (terms = []) => (terms.length ? terms.map(escapePattern).join("|") : "(?!)");
const words = (pattern, flags = "g") => new RegExp(`\\b(?:${pattern})\\b`, flags);
const blank = (text) => text.replace(/[^\n]/g, " ");

function neutralPolicy(config) {
  const policy = config.neutralReminders;
  if (!policy) return;
  const ours = ownership(config.kinOwned);
  const exempt = ownership(policy.neutralCodeExempt);
  const vendorHome = ownership(policy.vendorExempt);
  const regionHome = ownership(policy.regionExempt);
  const tools = ownership(policy.modelToolFiles);
  const instructions = ownership(policy.modelInstructionFiles);
  const branchIds = alternatives(policy.vendorBranchTerms);
  const branchPrefixes = alternatives(policy.vendorBranchPrefixes);
  const models = alternatives(policy.vendorModelPrefixes);
  return {
    vendor: words(`${alternatives(policy.vendorTerms)}|(?:${models})-?\\d[\\w.-]*`, "gi"),
    quoted: words(alternatives(policy.vendorQuotedTerms), "gi"),
    branch: new RegExp(
      `\\b(?:${alternatives(policy.vendorBranchFields)})\\s*[!=]==?\\s*(["'])(${branchIds}|(?:${branchPrefixes})\\w*)\\1`,
      "gi",
    ),
    region: new RegExp(
      `${alternatives(policy.regionSymbols)}|\\b(?:${alternatives(policy.regionTerms)})\\b`,
      "g",
    ),
    scope(file) {
      if (!codeFile.test(file) || nonProduct.test(file) || exempt(file)) return;
      const owned = ours(file);
      const vendor = owned && !vendorHome(file);
      const region = owned && !regionHome(file);
      const tool = tools(file);
      const instruction = instructions(file);
      if (vendor || region || tool || instruction) return { vendor, region, tool, instruction };
    },
  };
}

function sourceLines(source) {
  const tokens =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
  let end = 0;
  let code = "";
  let quoted = "";
  let text = "";
  for (const match of source.matchAll(tokens)) {
    const gap = source.slice(end, match.index);
    const token = match[0];
    const comment = token.startsWith("/");
    code += gap + blank(token);
    quoted += blank(gap) + (comment ? blank(token) : token);
    text += gap + (comment ? blank(token) : token);
    end = match.index + token.length;
  }
  const tail = source.slice(end);
  return { code: code + tail, quoted: quoted + blank(tail), text: text + tail };
}

function termMatches(policy, scope, text, quoted, code) {
  const matches = [];
  if (scope.region) {
    for (const match of text.matchAll(policy.region)) matches.push(["region", match[0]]);
  }
  if (scope.vendor) {
    const vendors = new Map();
    for (const match of text.matchAll(policy.vendor))
      vendors.set(match.index, match[0].toLowerCase().replace(/[.-]+$/, ""));
    for (const match of quoted.matchAll(policy.quoted))
      vendors.set(match.index, match[0].toLowerCase());
    for (const match of text.matchAll(policy.branch)) {
      if (code[match.index] === " ") continue;
      const term = match[2].toLowerCase();
      vendors.set(match.index + match[0].length - term.length - 1, term);
    }
    for (const term of vendors.values()) matches.push(["vendor", term]);
  }
  return matches;
}

function modelToolText({ text, code }) {
  const watched =
    /\b(?:description\s*:\s*(?:`(?:\\[\s\S]|[^`\\])*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\w+)|required\s*:\s*\[[^\]]*\])/g;
  return text
    .replace(watched, (field, offset) =>
      code[offset] !== " " ? field.replace(/[^\n]/g, "x") : field,
    )
    .split("\n");
}

function neutralSide(policy, scope, source, changed) {
  const counts = { vendor: new Map(), region: new Map() };
  const lines = sourceLines(source);
  const modelText = scope.tool ? modelToolText(lines) : [];
  const data = lines.text.split("\n");
  const quoted = lines.quoted.split("\n");
  const code = lines.code.split("\n");
  const model = [];
  for (const line of changed) {
    const text = data[line - 1];
    if (!text?.trim()) continue;
    for (const [rule, term] of termMatches(policy, scope, text, quoted[line - 1], code[line - 1])) {
      if (!counts[rule].has(term)) counts[rule].set(term, []);
      counts[rule].get(term).push(line);
    }
    if (
      (scope.tool && modelText[line - 1] !== text) ||
      (scope.instruction && quoted[line - 1].trim())
    )
      model.push(line);
  }
  return { ...counts, model };
}

export function neutralFindings(
  config,
  file,
  { before, after, removed, added },
  policy = neutralPolicy(config),
) {
  const scope = policy?.scope(file);
  if (!scope) return;
  const previous = neutralSide(policy, scope, before, removed);
  const current = neutralSide(policy, scope, after, added);
  const gained = (rule) =>
    [...current[rule]].flatMap(([term, lines]) => {
      const count = lines.length - (previous[rule].get(term)?.length ?? 0);
      return count > 0 ? [{ term, count, lines: [...new Set(lines)] }] : [];
    });
  return {
    vendor: gained("vendor"),
    region: gained("region"),
    model: { removed: previous.model, added: current.model },
  };
}

export function remindersFor({
  changes,
  upstreamFiles,
  before,
  after,
  config,
  knownAtBase,
  pr,
  readManifest,
  commits = [],
  neutral = new Map(),
  repository = pr?.repository,
}) {
  const ours = ownership(config.kinOwned);
  const known = new Set(config.knownT3Files);
  const newTerritory = [];
  const growth = [];
  const visual = [];
  const dependencies = [];
  const vendors = [];
  const regions = [];
  const modelText = [];
  let shrunkLines = 0;
  let shrunkFiles = 0;
  for (const { file, status } of changes) {
    const dependency = dependencyChange(file, status, ours, readManifest);
    if (dependency) dependencies.push(dependency);
    const findings = neutral.get(file);
    if (findings) {
      const entries = (hits) =>
        hits.map(({ term, count }) => `${showPath(file)}: ${term} (+${count})`);
      vendors.push(...entries(findings.vendor));
      regions.push(...entries(findings.region));
      if (findings.model.removed.length || findings.model.added.length)
        modelText.push(showPath(file));
    }
    if (skipped.test(file)) continue;
    if (!ours(file)) {
      const path = showPath(file);
      if (status === "A") newTerritory.push(`${path} (new path outside our folders)`);
      if (upstreamFiles.has(file)) {
        const previous = before.get(file) ?? 0;
        const current = after.get(file) ?? 0;
        const delta = current - previous;
        if (!known.has(file) && (status === "D" || (previous === 0 && current > 0))) {
          newTerritory.push(
            `${path} (${status === "D" ? "T3 file removed" : "first fork edit to a T3 file"})`,
          );
        }
        if (knownAtBase.has(file) && delta > T3_GROWTH_LIMIT) {
          growth.push(`${path}: ${previous} -> ${current} (+${delta} lines)`);
        }
        if (delta < 0) {
          shrunkLines -= delta;
          shrunkFiles++;
        }
      }
    }
    if (visualRoot.test(file) && !nonProduct.test(file) && visualFile.test(file))
      visual.push(showPath(file));
  }

  const labels = new Set(pr?.labels);
  const acknowledged = labels.has("reminders-acknowledged");
  const noVisualChange =
    labels.has("no-visual-change") ||
    /^No visual change:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? "");
  const vendorNamed = /^Vendor name:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? "");
  const regionNamed = /^Region:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? "");
  const evalCompared = /^Eval comparison:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? "");
  const bodyReferences = repository ? otherRepositoryReferences(pr?.body ?? "", repository) : [];
  const commitReferences = repository
    ? commits.flatMap(([commit, message]) =>
        [...otherRepositoryReferences(message, repository)].map(
          (reference) => `commit ${commit.slice(0, 12)}: ${reference}`,
        ),
      )
    : [];
  const reminders = [
    {
      label: "t3-file-new",
      files: newTerritory,
      bypassed: acknowledged,
      why: "New edits to untouched T3 files and new paths outside our ownership rules make upstream syncs harder.",
      fix: "Move the code into a file of ours and leave a hook (for a test: <name>.kin.test.ts beside the file).",
      bypass:
        "List the T3 file in knownT3Files or claim the new path or pattern in kinOwned in this pull request.",
    },
    {
      label: "t3-file-grew",
      files: growth,
      bypassed: acknowledged || /^T3 growth:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? ""),
      why: `These known T3 files each gained more than ${T3_GROWTH_LIMIT} lines of fork changes, making the next upstream sync harder.`,
      fix: "Move the block into a file of ours and leave a one-line call.",
      bypass:
        "If it belongs in the T3 file, write T3 growth: <why> in the pull request description.",
    },
    {
      label: "needs-screenshots",
      files: pr && !noVisualChange && !hasMedia(pr.body) ? visual : [],
      bypassed: acknowledged,
      why: "These files may change what people see, and the pull request description has no screenshot or recording.",
      fix: "Add before-and-after screenshots (or a short recording for motion) to the description.",
      bypass:
        "For a change with no visible effect, add the no-visual-change label or a line: No visual change: <why>.",
    },
    {
      label: "dependency-change",
      files: dependencies,
      bypassed: acknowledged || /^Dependency change:[^\S\r\n]*\S[^\r\n]*$/im.test(pr?.body ?? ""),
      why: "Dependencies and their pinned versions follow T3 Code; upgrades arrive with the next merge from T3.",
      fix: "Keep the versions and dependency files from T3 Code.",
      bypass:
        "For a genuine need (a security fix that cannot wait or a vetted dependency for our own code), write Dependency change: <why> in the pull request description.",
    },
    {
      label: "external-reference",
      files: [
        ...[...bodyReferences].map((reference) => `PR body: ${reference}`),
        ...commitReferences,
      ],
      bypassed: acknowledged,
      why: "A cross-repository reference posts a backlink on the other project's page.",
      fix: "Write the project's name and the number in plain text.",
      bypass: commitReferences.length
        ? "For commit messages, the backlink already exists once pushed. Fix it next time unless the branch is still private."
        : "Remove the cross-repository references from the pull request description.",
    },
    {
      label: "vendor-named",
      files: vendors,
      bypassed: acknowledged || vendorNamed,
      why: "These files gained vendor names or comparisons outside their adapters.",
      fix: "Keep provider and service names inside the adapters (lead/turn/providers/, packages/provider-*/, orchestration-v2/Adapters/, kinProviders.ts, or the mail vendor descriptors in connections/) and use the shared interface.",
      bypass: "If the name belongs here, write Vendor name: <why> in the pull request description.",
    },
    {
      label: "region-baked",
      files: regions,
      bypassed: acknowledged || regionNamed,
      why: "These files gained a hard-coded country, currency, tax, payment rail, or bank term.",
      fix: "Read the value from team settings or the region module.",
      bypass: "If the value belongs here, write Region: <why> in the pull request description.",
    },
    {
      label: "model-text-unmeasured",
      files: pr ? modelText : [],
      bypassed: acknowledged || evalCompared,
      why: "Tool descriptions, required lists, or agent instructions need eval evidence.",
      fix: "Run the comparison in evals/README.md and summarize the result.",
      bypass: "Write Eval comparison: <result or why not needed> in the pull request description.",
    },
  ].filter(({ files }) => files.length > 0);
  const info = [];
  if (shrunkFiles) {
    const lines = shrunkLines === 1 ? "line" : "lines";
    const files = shrunkFiles === 1 ? "file" : "files";
    info.push(`T3 footprint shrank by ${shrunkLines} ${lines} across ${shrunkFiles} ${files}.`);
  }
  if (!pr && visual.length > 0) {
    info.push(
      "This branch changes what people see: the pull request needs before-and-after screenshots.",
    );
  }
  if (!pr && modelText.length > 0) {
    info.push(
      `This branch changes model-facing text: add Eval comparison: <result or why not needed> to the pull request.\n${modelText.map((file) => `  ${file}`).join("\n")}`,
    );
  }
  const blocks = reminders.map(({ label, files, bypassed, why, fix, bypass }) =>
    [
      `${bypassed ? "acknowledged: " : ""}${label}`,
      ...files.map((file) => `  ${file}`),
      why,
      `Fix: ${fix}`,
      `Bypass: ${bypass} Or add the reminders-acknowledged label.`,
    ].join("\n"),
  );
  return {
    output: [...info, ...blocks, ...(blocks.length ? [] : ["PR reminders: no blockers."])].join(
      "\n\n",
    ),
    reminders: reminders.map(({ label, bypassed }) => ({ label, bypassed })),
    ok: reminders.every(({ bypassed }) => bypassed),
  };
}

const gitBytes = (...args) => gitBytesWithInput(undefined, args);

function gitBytesWithInput(input, args) {
  return NodeChildProcess.execFileSync("git", ["--literal-pathspecs", ...args], {
    input,
    maxBuffer: 32 * 1024 * 1024,
  });
}

const git = (...args) => gitBytes(...args).toString("utf8");

const ancestor = (from, to) =>
  NodeChildProcess.spawnSync("git", ["merge-base", "--is-ancestor", from, to]).status === 0;
const split = (text) => (text === "" ? [] : text.slice(0, -1).split("\0"));
const diff = (...args) => git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...args);
const readConfig = (ref) => JSON.parse(git("show", `${ref}:${configPath}`));
const fullCommit = (ref) =>
  git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();

function validateConfig(config, head, writingKnown) {
  const problem = upstreamBaseProblem(config?.upstreamBase, (ref) => ancestor(ref, head));
  if (problem) throw new Error(problem);
  for (const field of writingKnown ? ["kinOwned"] : ["kinOwned", "knownT3Files"]) {
    if (
      !Array.isArray(config[field]) ||
      !config[field].every((value) => typeof value === "string")
    ) {
      throw new Error(`${configPath}: ${field} must be an array of paths.`);
    }
  }
}

function pathBatches(files, read) {
  const result = [];
  let batch = [];
  let bytes = 0;
  for (const file of files) {
    if (bytes >= 60_000) {
      result.push(...read(batch));
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += Buffer.byteLength(file) + 1;
  }
  if (batch.length) result.push(...read(batch));
  return result;
}

function readBlobs(ids) {
  if (!ids.length) return new Map();
  const output = gitBytesWithInput(`${ids.join("\n")}\n`, ["cat-file", "--batch"]);
  const blobs = new Map();
  let offset = 0;
  for (const oid of ids) {
    const end = output.indexOf(10, offset);
    const [, actual, size] =
      /^([0-9a-f]+) blob (\d+)$/.exec(output.toString("utf8", offset, end)) ?? [];
    if (actual !== oid) throw new Error(`Could not load source blob ${oid}.`);
    offset = end + 1;
    blobs.set(oid, output.toString("utf8", offset, offset + Number(size)));
    offset += Number(size) + 1;
  }
  return blobs;
}

export function readNeutralDiff(config, from, head, changes) {
  const policy = neutralPolicy(config);
  if (!policy) return new Map();
  const files = changes.map(({ file }) => file).filter((file) => policy.scope(file));
  return new Map(
    pathBatches(files, (batch) => {
      const patch = diff(
        "--patch-with-raw",
        "-z",
        "--no-abbrev",
        "--unified=0",
        "--inter-hunk-context=0",
        "--no-color",
        "--submodule=short",
        from,
        head,
        "--",
        ...batch,
      );
      if (!patch) return [];
      const divider = patch.indexOf("\0\0");
      if (divider < 0) throw new Error("Missing raw paths in the neutral reminder diff.");
      const raw = patch.slice(0, divider).split("\0");
      const hunks = patch
        .slice(divider + 2)
        .split(/^diff --git /m)
        .slice(1);
      if (hunks.length * 2 !== raw.length)
        throw new Error("Unexpected paths in the neutral reminder diff.");
      const entries = hunks.flatMap((hunk, index) => {
        const [oldMode, newMode, oldId, newId] = raw[index * 2].slice(1).split(" ");
        const removed = [];
        const added = [];
        for (const [, left, leftCount, right, rightCount] of hunk.matchAll(
          /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
        )) {
          for (let i = 0; i < Number(leftCount ?? 1); i++) removed.push(Number(left) + i);
          for (let i = 0; i < Number(rightCount ?? 1); i++) added.push(Number(right) + i);
        }
        if (!removed.length && !added.length) return [];
        return [
          {
            file: raw[index * 2 + 1],
            oldId: oldMode.startsWith("100") ? oldId : undefined,
            newId: newMode.startsWith("100") ? newId : undefined,
            removed,
            added,
          },
        ];
      });
      const ids = [
        ...new Set(entries.flatMap(({ oldId, newId }) => [oldId, newId]).filter(Boolean)),
      ];
      const blobs = readBlobs(ids);
      return entries.map(({ file, oldId, newId, removed, added }) => [
        file,
        neutralFindings(
          config,
          file,
          {
            before: blobs.get(oldId) ?? "",
            after: blobs.get(newId) ?? "",
            removed,
            added,
          },
          policy,
        ),
      ]);
    }),
  );
}

function readManifests(ref, files) {
  return new Map(
    pathBatches(files, (batch) => {
      const entries = split(git("ls-tree", "-rlz", ref, "--", ...batch));
      const sizes = new Map(
        entries.map((row) => {
          const [, size, path] = /^\d+ blob [0-9a-f]+ +([0-9]+)\t(.*)$/s.exec(row) ?? [];
          return [path, Number(size)];
        }),
      );
      // Git show concatenates blobs without separators, so use the tree's byte lengths.
      const blobs = gitBytes("show", ...batch.map((file) => `${ref}:${file}`));
      let offset = 0;
      return batch.map((file) => {
        const start = offset;
        offset += sizes.get(file) ?? 0;
        try {
          const manifest = JSON.parse(blobs.toString("utf8", start, offset));
          if (manifest && typeof manifest === "object" && !Array.isArray(manifest))
            return [file, manifest];
        } catch {
          // Report the path rather than echoing the invalid blob.
        }
        throw new Error(`${showPath(file)} at ${ref.slice(0, 12)}: expected a JSON object`);
      });
    }),
  );
}

const lineCounts = (rows) =>
  rows.map((row) => {
    const [, added, deleted, file] = /^([^\t]+)\t([^\t]+)\t(.*)$/s.exec(row);
    return [file, (Number(added) || 0) + (Number(deleted) || 0)];
  });

function writeKnown(ref) {
  const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8"));
  validateConfig(config, ref, true);
  const ours = ownership(config.kinOwned);
  const upstream = new Set(split(git("ls-tree", "-r", "--name-only", "-z", config.upstreamBase)));
  const knownT3Files = lineCounts(split(diff("--numstat", "-z", config.upstreamBase, ref)))
    .filter(
      ([file, lines]) => lines > 0 && upstream.has(file) && !ours(file) && !skipped.test(file),
    )
    .map(([file]) => file)
    .sort();
  NodeFS.writeFileSync(configPath, `${JSON.stringify({ ...config, knownT3Files }, null, 2)}\n`);
  console.log(`Wrote ${knownT3Files.length} known T3 files from ${ref}.`);
}

function readPullRequest(file) {
  if (!file) return undefined;
  const input = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const pr = input.pull_request ?? input;
  return {
    head: input.pull_request?.head.sha ?? pr.headRefOid,
    body: pr.body ?? "",
    repository: input.repository?.full_name ?? pr.base?.repo?.full_name,
    labels: (pr.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)),
  };
}

function forkRepository() {
  for (const name of ["mine", "origin"]) {
    const remote = NodeChildProcess.spawnSync("git", ["remote", "get-url", name], {
      encoding: "utf8",
    });
    if (remote.status !== 0) continue;
    const repository = /(?:^|[/@])github\.com[:/]([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote.stdout.trim(),
    )?.[1];
    if (repository) return repository;
  }
}

function review(baseRef, pr) {
  const head = fullCommit(pr?.head ?? "HEAD");
  const mergeBase = git("merge-base", fullCommit(baseRef), head).trim();
  const config = readConfig(head);
  validateConfig(config, head, false);
  const { upstreamBase, kinOwned } = config;
  const previous = readConfig(mergeBase);
  const previousBase = previous.upstreamBase;
  const syncs = split(
    git(
      "log",
      "--first-parent",
      "--merges",
      "-z",
      "--format=%H%x00%P%x00%B",
      `${mergeBase}..${head}`,
    ),
  );
  let sync;
  for (let i = 0; i < syncs.length; i += 3) {
    const [commit, parents, message] = syncs.slice(i, i + 3);
    if (!/^Sync-upstream:/m.test(message)) continue;
    const [, upstream, ...others] = parents.split(" ");
    if (
      upstream !== upstreamBase ||
      others.length ||
      previousBase === upstreamBase ||
      (previousBase !== undefined && !ancestor(previousBase, upstreamBase))
    ) {
      throw new Error(
        `${configPath}: Sync-upstream merge ${commit} must advance upstreamBase to its second parent (${upstream}).`,
      );
    }
    sync = commit;
    break;
  }
  if (!sync && previousBase !== undefined && previousBase !== upstreamBase) {
    throw new Error(`${configPath}: upstreamBase can only advance in a Sync-upstream merge PR.`);
  }

  // A move is a removal and an addition, without loading unrelated blobs for rename detection.
  const from = sync ?? mergeBase;
  const status = split(diff("--name-status", "-z", from, head));
  const changes = [];
  for (let i = 0; i < status.length; i += 2)
    changes.push({ status: status[i], file: status[i + 1] });
  const ours = ownership(kinOwned);
  const candidates = changes
    .map(({ file }) => file)
    .filter((file) => !skipped.test(file) && !ours(file));
  const upstreamFiles = new Set(
    pathBatches(candidates, (files) =>
      split(git("ls-tree", "-r", "--name-only", "-z", upstreamBase, "--", ...files)),
    ),
  );
  const t3 = candidates.filter((file) => upstreamFiles.has(file));
  const stats = (ref) =>
    new Map(
      lineCounts(
        pathBatches(t3, (files) =>
          split(diff("--numstat", "-z", upstreamBase, ref, "--", ...files)),
        ),
      ),
    );
  const before = stats(from);
  const manifests = changes.filter(({ file }) => packageManifest.test(file));
  const readSide = (ref, absent) =>
    readManifests(
      ref,
      manifests.filter(({ status }) => status !== absent).map(({ file }) => file),
    );
  const manifestBySide = { before: readSide(from, "A"), after: readSide(head, "D") };
  const messages = split(
    git("log", "-z", "--format=%H%x00%B", head, `^${mergeBase}`, `^${upstreamBase}`),
  );
  const commits = [];
  for (let i = 0; i < messages.length; i += 2)
    if (messages[i] !== sync) commits.push([messages[i], messages[i + 1]]);
  const result = remindersFor({
    changes,
    upstreamFiles,
    before,
    after: stats(head),
    config,
    knownAtBase: new Set(
      sync
        ? config.knownT3Files.filter((file) => (before.get(file) ?? 0) > 0)
        : (previous.knownT3Files ??
            config.knownT3Files.filter((file) => (before.get(file) ?? 0) > 0)),
    ),
    pr,
    neutral: readNeutralDiff(config, from, head, changes),
    readManifest: (side, file) => manifestBySide[side].get(file),
    commits,
    repository: pr?.repository ?? forkRepository(),
  });
  if (sync)
    result.output = `Upstream sync: checking fork changes after ${sync.slice(0, 12)}.\n\n${result.output}`;
  return result;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const [, , base, eventFile, outputFile] = process.argv;
  try {
    if (base === "--write-known" && !outputFile) {
      writeKnown(fullCommit(eventFile ?? "HEAD"));
    } else {
      if (!base || process.argv.length > 5) {
        throw new Error(
          "Usage: kin-pr-reminders.mjs <base-ref> [pr-json [result-json]] | --write-known [ref]",
        );
      }
      const result = review(base, readPullRequest(eventFile));
      if (outputFile) NodeFS.writeFileSync(outputFile, JSON.stringify(result.reminders));
      console.log(result.output);
      if (process.env.GITHUB_STEP_SUMMARY) {
        const fence = "~".repeat(
          1 +
            [...result.output.matchAll(/~+/g)].reduce((max, [run]) => Math.max(max, run.length), 2),
        );
        NodeFS.appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `${fence}text\n${result.output}\n${fence}\n`,
        );
      }
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`PR reminders: ${error.message}`);
    process.exitCode = 1;
  }
}
