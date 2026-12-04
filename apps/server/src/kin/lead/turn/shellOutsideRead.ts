import { kinIsLocalOnlyHost } from "@t3tools/contracts";

import {
  doubleQuotedShellSubstitutions,
  isShellCommand,
  isShellCommandBreak,
  isShellCommandFlag,
  shellCommandWords,
  singleQuotedShellScript,
  unquoteShellWord,
} from "../../../shellCommandWords.ts";

export const webHost = (url: unknown) =>
  typeof url === "string" ? URL.parse(url)?.hostname || undefined : undefined;

const remoteHost = (word: string) => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return webHost(word);
  return /^(?:[\w.-]+@)?([\w.-]+):[^:]/.exec(word)?.[1];
};

const executable = (word: string) => word.split("/").at(-1) ?? word;

const ghReads = new Map<string, ReadonlyArray<string>>([
  ["agent-task", ["list", "view"]],
  ["attestation", ["download", "verify", "trusted-root"]],
  ["cache", ["list"]],
  ["codespace", ["cp", "list", "logs", "ssh", "view"]],
  ["discussion", ["list", "view"]],
  ["extension", ["browse", "exec", "install", "search", "upgrade"]],
  ["gist", ["clone", "list", "view"]],
  [
    "issue",
    ["close", "delete", "list", "lock", "pin", "reopen", "status", "unlock", "unpin", "view"],
  ],
  ["label", ["list"]],
  ["org", ["list"]],
  [
    "pr",
    [
      "checkout",
      "checks",
      "close",
      "diff",
      "list",
      "lock",
      "merge",
      "ready",
      "reopen",
      "status",
      "unlock",
      "view",
    ],
  ],
  ["project", ["field-list", "item-list", "list", "view"]],
  ["release", ["download", "list", "verify", "verify-asset", "view"]],
  ["repo", ["clone", "list", "read-dir", "read-file", "sync", "view"]],
  ["ruleset", ["check", "list", "view"]],
  ["run", ["download", "list", "view", "watch"]],
  ["search", ["code", "commits", "issues", "prs", "repos"]],
  ["skill", ["install", "preview", "search", "update"]],
  ["variable", ["get", "list"]],
  ["workflow", ["list", "view"]],
]);

const ghReadAliases = new Map([
  ["agent-tasks", "agent-task"],
  ["agent", "agent-task"],
  ["agents", "agent-task"],
  ["cs", "codespace"],
  ["at", "attestation"],
  ["ext", "extension"],
  ["extensions", "extension"],
  ["rs", "ruleset"],
  ["skills", "skill"],
]);

const otherGhBuiltins = new Set(
  "alias api auth browse co completion config copilot gpg-key help licenses preview secret ssh-key status".split(
    " ",
  ),
);

const hostName = (host: string | undefined) =>
  host !== undefined && /^[a-z0-9.-]+$/i.test(host) ? host.toLowerCase() : undefined;

const ghRepoHost = (repo: string | undefined) =>
  hostName(/^(.*?)\/[^/]+\/[^/]+$/.exec(repo ?? "")?.[1]);

function ghRead(args: ReadonlyArray<string>, envHost: string | undefined) {
  let host: string | undefined;
  let repoHost: string | undefined;
  let silent = false;
  let clone = false;
  let template = false;
  let help = false;
  let listBranches = false;
  let checkoutBranch = false;
  let worktreeOrBundledFlag = false;
  const parts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--") break;
    if (word === "--help" || word === "-h") help = true;
    if (word === "--silent" || word === "--silent=true") silent = true;
    if (word === "--silent=false") silent = false;
    if (word === "--clone" || word === "--clone=true" || word === "-c") clone = true;
    if (word === "--clone=false") clone = false;
    const develop = parts[0] === "issue" && parts[1] === "develop";
    if (develop && /^(?:--(?:base|branch-repo|issue-repo|name)|-[bin])$/.test(word)) {
      i++;
      continue;
    }
    const branchFlag = /^(--list|--checkout|-l|-c)(?:=(.*))?$/s.exec(word);
    if (branchFlag !== null) {
      const [, flag, value] = branchFlag;
      const enabled = !/^(?:false|0|f)$/i.test(value ?? "");
      if (flag === "--list" || flag === "-l") listBranches = enabled;
      else checkoutBranch = enabled;
      if (develop) continue;
    } else if (/^(?:--worktree(?:=|$)|-[lc][^=])/.test(word)) {
      worktreeOrBundledFlag = true;
    }
    const match =
      /^(--(?:repo|hostname|method|field|raw-field|input|header|jq|template|preview|cache|json|limit)|-[RXfFHqtpl])(?:(?:=|(?<=^-[A-Za-z]))(.*))?$/s.exec(
        word,
      );
    if (match !== null) {
      const [, flag, attached] = match;
      const value = attached ?? args[++i];
      if (flag === "-R" || flag === "--repo") {
        repoHost = ghRepoHost(value);
      } else if (flag === "--hostname") {
        host = hostName(value);
      } else if (flag === "--template" || flag === "-p") {
        template = value !== undefined && value !== "";
      }
    } else if (!word.startsWith("-") && parts.length < 3) {
      parts.push(word);
    }
  }
  const [root, sub, action] = parts;
  if (root === undefined) return;
  const group = ghReadAliases.get(root) ?? root;
  const unknown = !ghReads.has(group) && !otherGhBuiltins.has(group);
  if (help && !unknown && !(group === "extension" && sub === "exec")) return;
  if (group === "api") {
    if (silent) return;
  } else if (
    !unknown &&
    group !== "co" &&
    group !== "status" &&
    !ghReads.get(group)?.includes(sub === "ls" ? "list" : (sub ?? "")) &&
    !(
      group === "issue" &&
      sub === "artifact" &&
      ["list", "ls", "download", "view"].includes(action ?? "")
    ) &&
    !(
      group === "issue" &&
      sub === "develop" &&
      (listBranches || checkoutBranch || worktreeOrBundledFlag)
    ) &&
    !(group === "repo" && clone && (sub === "fork" || (sub === "create" && template))) &&
    !(
      group === "repo" &&
      ["autolink", "deploy-key", "gitignore", "license"].includes(sub ?? "") &&
      ["list", "ls", "view"].includes(action ?? "")
    )
  ) {
    return;
  }
  return {
    host:
      host ??
      repoHost ??
      webHost(sub) ??
      webHost(action) ??
      (group === "repo" ? ghRepoHost(action) : undefined) ??
      envHost ??
      "github.com",
  };
}

const fetchTarget = (word: string) => {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(word) ? word : `http://${word}`;
  const host = webHost(url);
  // Restrict the exemption to literal HTTP hosts, not URL-parser normalization or shell syntax.
  const literal = /^https?:\/\/(\[::1\]|[a-z0-9.-]+)(?::\d+)?(?:[/?#]|$)/i.exec(url)?.[1];
  const local = host !== undefined && literal?.toLowerCase() === host && kinIsLocalOnlyHost(host);
  return { host, local };
};

const localFetchFlags = new Set([
  "--silent",
  "--compressed",
  "--show-error",
  "--fail",
  "--fail-with-body",
  "--head",
  "--include",
  "--verbose",
  "--quiet",
  "--no-verbose",
  "--globoff",
  "--insecure",
  "--no-progress-meter",
  "--disable",
  "--no-config",
  "--no-proxy",
  "--no-location",
]);
const localFetchValues = new Set([
  "--output",
  "--retry",
  "--json",
  "--upload-file",
  "--output-document",
  "--output-file",
  "--header",
  "--user",
  "--user-agent",
  "--referer",
  "--request",
  "--data",
  "--data-raw",
  "--data-binary",
  "--connect-timeout",
  "--max-time",
  "--timeout",
  "--write-out",
]);

function fetchRead(
  program: "curl" | "wget",
  args: ReadonlyArray<string>,
  routedByEnv: boolean,
  dynamicTargets: boolean,
  bareStar: boolean,
) {
  let options = true;
  let uncertain = routedByEnv;
  let redirects = program === "wget";
  let localHost: string | undefined;
  let unclearTarget = false;
  const target = (word: string) => {
    const { host, local } = fetchTarget(word);
    if (!local && host !== undefined) return { host };
    if (local) localHost ??= host;
    else unclearTarget = true;
    return undefined;
  };
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!options || !word.startsWith("-") || word === "-") {
      const outside = target(word);
      if (outside !== undefined) return outside;
    } else if (word === "--") {
      options = false;
    } else if (word.startsWith("--")) {
      const equals = word.indexOf("=");
      const flag = equals < 0 ? word : word.slice(0, equals);
      const value = () => (equals < 0 ? args[++i] : word.slice(equals + 1));
      if (flag === "--help" || flag === "--version") return;
      if (flag === "--config" || (program === "wget" && flag === "--input-file"))
        return { host: undefined };
      if (program === "curl" && flag === "--url") {
        const url = value();
        if (url !== undefined) {
          const outside = target(url);
          if (outside !== undefined) return outside;
        }
      } else if (program === "curl" && word === "--noproxy" && args[i + 1] === "*" && !bareStar) {
        i++;
      } else if (flag === "--max-redirect" && program === "wget") {
        redirects = value() !== "0";
      } else if (localFetchValues.has(flag)) {
        const argument = value();
        if (flag === "--header" && /^\s*(?:host|:authority)\s*:/i.test(argument ?? ""))
          uncertain = true;
      } else if (!localFetchFlags.has(flag)) {
        if (
          ["--proxy", "--preproxy", "--resolve", "--connect-to", "--request-target"].includes(flag)
        )
          value();
        uncertain = true;
      }
    } else {
      for (let j = 1; j < word.length; j++) {
        const flag = word[j]!;
        if (
          (program === "curl" && flag === "K") ||
          (program === "wget" && (flag === "i" || flag === "e"))
        )
          return { host: undefined };
        if (program === "wget" && "hV".includes(flag)) return;
        if (program === "curl" && (flag === "h" || flag === "V")) return;
        if ((program === "curl" ? "oHuAedXmwT" : "OoUT").includes(flag)) {
          const argument = word.slice(j + 1) || args[++i];
          if (flag === "H" && /^\s*(?:host|:authority)\s*:/i.test(argument ?? "")) uncertain = true;
          break;
        }
        if (!(program === "curl" ? "sfSvIiNgkq46" : "qvS46").includes(flag)) uncertain = true;
        if (program === "curl" && "xU".includes(flag)) {
          if (j + 1 === word.length) i++;
          break;
        }
      }
    }
  }
  return dynamicTargets || unclearTarget || (localHost !== undefined && (uncertain || redirects))
    ? { host: undefined }
    : undefined;
}

const shellPrefixes = new Set(["then", "do", "else", "elif", "if", "while", "until", "{", "!"]);
const wrapperValues = new Map<string, ReadonlyArray<string>>([
  ["timeout", ["-k", "-s", "--kill-after", "--signal"]],
  [
    "sudo",
    [
      "-u",
      "-g",
      "-h",
      "-p",
      "-C",
      "-D",
      "-R",
      "-T",
      "--user",
      "--group",
      "--host",
      "--prompt",
      "--close-from",
      "--chdir",
      "--chroot",
      "--command-timeout",
    ],
  ],
  ["env", ["-u", "-C", "-P", "--unset", "--chdir"]],
  ["nice", ["-n", "--adjustment"]],
  ["nohup", []],
  ["time", ["-f", "-o", "--format", "--output"]],
  ["stdbuf", ["-i", "-o", "-e", "--input", "--output", "--error"]],
  [
    "xargs",
    [
      "-a",
      "-E",
      "-I",
      "-L",
      "-n",
      "-P",
      "-s",
      "-d",
      "--arg-file",
      "--eof",
      "--replace",
      "--max-lines",
      "--max-args",
      "--max-procs",
      "--max-chars",
      "--delimiter",
      "--process-slot-var",
    ],
  ],
  ["command", []],
  ["exec", ["-a"]],
  ["busybox", []],
]);

const MAX_NESTED_SHELLS = 3;

const isProxyAssignment = (word: string) => /^(?:http|https|all|ftp)_proxy=/i.test(word);

function readFrom(
  words: ReadonlyArray<string>,
  nested: number,
  routedByEnv = words.some(isProxyAssignment),
  bareStar = false,
) {
  let index = 0;
  let dynamicTargets = false;
  while (words[index] !== undefined) {
    const word = words[index]!;
    if (/^[a-z_][a-z0-9_]*=/i.test(word) || shellPrefixes.has(word)) {
      index++;
      continue;
    }
    const wrapper = executable(word);
    const values = wrapperValues.get(wrapper);
    if (values === undefined) break;
    if (wrapper === "xargs") dynamicTargets = true;
    index++;
    while (words[index]?.startsWith("-")) {
      const flag = words[index++]!;
      if (flag === "--") break;
      if (
        flag === "--help" ||
        flag === "--version" ||
        (wrapper === "command" && /^-[a-z]*[vV]/.test(flag)) ||
        (wrapper === "sudo" && /^-[lvVkK]$/.test(flag))
      )
        return;
      const split =
        wrapper === "env" && nested > 0
          ? /^(?:-S(.*)|--split-string(?:=(.*))?)$/s.exec(flag)
          : null;
      if (split !== null) {
        const script = split[1] || split[2] || words[index];
        return scanShell(
          script === undefined ? undefined : unquoteShellWord(script),
          nested - 1,
          routedByEnv,
        );
      }
      const shortValue = /^-[^-]/.test(flag)
        ? Array.from(flag.slice(1)).findIndex((letter) => values.includes(`-${letter}`))
        : -1;
      if (values.includes(flag) || (shortValue >= 0 && shortValue === flag.length - 2)) index++;
    }
    if (wrapper === "timeout") index++;
  }
  const command = words[index];
  if (command === undefined) return;
  const program = executable(command);
  const args = words.slice(index + 1);
  if (nested > 0 && program === "eval") return scanShell(args.join(" "), nested - 1, routedByEnv);
  if (nested > 0 && isShellCommand(program)) {
    const flag = args.findIndex(isShellCommandFlag);
    const script = args[flag + 1] === "--" ? args[flag + 2] : args[flag + 1];
    return flag < 0 ? undefined : scanShell(script, nested - 1, routedByEnv);
  }
  if (program === "curl" || program === "wget")
    return fetchRead(program, args, routedByEnv, dynamicTargets, bareStar);
  if (program === "gh") {
    const envHost = words.slice(0, index).findLast((word) => word.startsWith("GH_HOST="));
    return ghRead(args, hostName(unquoteShellWord(envHost?.slice(8) ?? "")));
  }
  if (program !== "git") return;
  let subcommand = 0;
  while (args[subcommand]?.startsWith("-")) {
    subcommand += ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(
      args[subcommand]!,
    )
      ? 2
      : 1;
  }
  const sub = args[subcommand];
  if (sub === "submodule") {
    const rest = args.slice(subcommand + 1);
    const separator = rest.indexOf("--");
    const options = separator === -1 ? rest : rest.slice(0, separator);
    return options.find((word) => !word.startsWith("-")) === "update" &&
      options.includes("--remote")
      ? { host: undefined }
      : undefined;
  }
  if (sub !== "clone" && sub !== "fetch" && sub !== "pull" && sub !== "ls-remote") return;
  const operands = args.slice(subcommand + 1);
  const positional = operands[0] === "--" ? operands.slice(1) : operands;
  // With a plain local repository operand, the rest are refspecs or the clone destination.
  if (
    (sub === "clone" || sub === "fetch") &&
    subcommand === 0 &&
    /^\.{1,2}\/|^\/(?!\/)/.test(positional[0] ?? "") &&
    positional.every((word) => !word.startsWith("-"))
  )
    return;
  // A configured remote name is not evidence of fetching a new repository.
  const host = operands.map(remoteHost).find((one) => one !== undefined);
  return host === undefined ? undefined : { host };
}

type OutsideRead = { readonly host: string | undefined };

function scanShell(
  command: string | undefined,
  nested: number,
  routedByEnv = false,
): OutsideRead | undefined {
  if (command === undefined) return;
  let words: Array<string> = [];
  let redirectTarget = false;
  let bareStar = false;
  for (const [word] of shellCommandWords(command)) {
    if (word === "\\\n") continue;
    if (isShellCommandBreak(word)) {
      redirectTarget = false;
      const read = readFrom(words, nested, routedByEnv, bareStar);
      if (read !== undefined) return read;
      words = [];
      bareStar = false;
    } else {
      if (nested > 0) {
        for (const script of doubleQuotedShellSubstitutions(word)) {
          const read = scanShell(script, nested - 1, routedByEnv);
          if (read !== undefined) return read;
        }
      }
      const consumesRedirectTarget = redirectTarget;
      redirectTarget = /^\d*(?:>>?|<)$/.test(word);
      if (consumesRedirectTarget || /^\d*(?:>>?|<)(?![<>])/.test(word)) continue;
      const value = singleQuotedShellScript(word) ?? unquoteShellWord(word);
      routedByEnv ||= isProxyAssignment(value);
      bareStar ||= word === "*";
      words.push(value);
    }
  }
  return readFrom(words, nested, routedByEnv, bareStar);
}

export function shellOutsideRead(
  command: string | ReadonlyArray<string> | null | undefined,
): OutsideRead | undefined {
  if (command == null) return;
  return typeof command === "string"
    ? scanShell(command, MAX_NESTED_SHELLS)
    : readFrom(command, MAX_NESTED_SHELLS);
}
