import { kinIsLocalOnlyHost } from "@t3tools/contracts";

import {
  isShellCommand,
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

const prefixes = new Set(["env", "command", "exec", "sudo"]);
const executable = (word: string) => word.split("/").at(-1) ?? word;

const ghReads = new Map<string, ReadonlyArray<string>>([
  ["agent-task", ["list", "view"]],
  ["attestation", ["download", "verify", "trusted-root"]],
  ["cache", ["list"]],
  ["codespace", ["list", "logs", "view"]],
  ["discussion", ["list", "view"]],
  ["extension", ["browse", "install", "search", "upgrade"]],
  ["gist", ["clone", "list", "view"]],
  ["issue", ["list", "status", "view"]],
  ["label", ["list"]],
  ["org", ["list"]],
  ["pr", ["checkout", "checks", "diff", "list", "status", "view"]],
  ["project", ["field-list", "item-list", "list", "view"]],
  ["release", ["download", "list", "verify", "verify-asset", "view"]],
  ["repo", ["clone", "list", "read-dir", "read-file", "sync", "view"]],
  ["ruleset", ["check", "list", "view"]],
  ["run", ["download", "list", "view", "watch"]],
  ["skill", ["install", "preview", "search", "update"]],
  ["variable", ["get", "list"]],
  ["workflow", ["list", "view"]],
]);

const ghReadAliases = new Map([
  ["agent-tasks", "agent-task"],
  ["agent", "agent-task"],
  ["agents", "agent-task"],
  ["cs", "codespace"],
  ["skills", "skill"],
]);

const hostName = (host: string | undefined) =>
  host !== undefined && /^[a-z0-9.-]+$/i.test(host) ? host.toLowerCase() : undefined;

function ghRead(args: ReadonlyArray<string>, envHost: string | undefined) {
  let host: string | undefined;
  let repoHost: string | undefined;
  let method: string | undefined;
  let hasFields = false;
  let query: string | undefined;
  const parts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === "--") break;
    if (word === "--help") return;
    const match =
      /^(--(?:repo|hostname|method|field|raw-field|input|header|jq|template|preview|cache|json|limit)|-[RXfFHqtpl])(?:(?:=|(?<=^-[A-Za-z]))(.*))?$/s.exec(
        word,
      );
    if (match !== null) {
      const [, flag, attached] = match;
      const value = attached ?? args[++i];
      if (flag === "-R" || flag === "--repo") {
        repoHost = hostName(/^(.*?)\/[^/]+\/[^/]+$/.exec(value ?? "")?.[1]);
      } else if (flag === "--hostname") {
        host = hostName(value);
      } else if (flag === "-X" || flag === "--method") {
        method = value?.toUpperCase();
      } else if (flag === "-f" || flag === "-F" || flag === "--raw-field" || flag === "--field") {
        hasFields = true;
        if (value?.startsWith("query=")) query = value.slice(6);
      } else if (flag === "--input") {
        hasFields = true;
      }
    } else if (!word.startsWith("-") && parts.length < 3) {
      parts.push(word);
    }
  }
  const [group, sub, action] = parts;
  if (group === undefined) return;
  if (group === "api") {
    if (sub === undefined) return;
    // GraphQL reads also use POST; only a literal mutation is known to be a write here.
    if (
      sub === "graphql"
        ? /^\s*mutation\b/.test(query ?? "")
        : !["GET", "HEAD"].includes(method ?? (hasFields ? "POST" : "GET"))
    )
      return;
  } else if (
    group !== "co" &&
    group !== "search" &&
    group !== "status" &&
    !ghReads
      .get(ghReadAliases.get(group) ?? group)
      ?.includes(sub === "ls" ? "list" : (sub ?? "")) &&
    !(
      group === "issue" &&
      sub === "artifact" &&
      (action === "list" || action === "ls" || action === "download")
    ) &&
    !(
      group === "repo" &&
      ["autolink", "deploy-key", "gitignore", "license"].includes(sub ?? "") &&
      ["list", "ls", "view"].includes(action ?? "")
    )
  ) {
    return;
  }
  return { host: host ?? repoHost ?? webHost(sub) ?? webHost(action) ?? envHost ?? "github.com" };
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

function fetchRead(program: "curl" | "wget", args: ReadonlyArray<string>, routedByEnv: boolean) {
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
        if ((program === "curl" ? "oHuAedXmw" : "OoUT").includes(flag)) {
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
  return unclearTarget || (localHost !== undefined && (uncertain || redirects))
    ? { host: undefined }
    : undefined;
}

function readFrom(words: ReadonlyArray<string>, allowShellWrapper: boolean) {
  const index = words.findIndex(
    (word) => !/^[a-z_][a-z0-9_]*=/i.test(word) && !prefixes.has(executable(word)),
  );
  const command = words[index];
  if (command === undefined) return;
  const program = executable(command);
  const args = words.slice(index + 1);
  if (allowShellWrapper && isShellCommand(program)) {
    const flag = args.findIndex(isShellCommandFlag);
    const script = flag < 0 ? undefined : args[flag + 1];
    return script === undefined ? undefined : shellOutsideRead(script, false);
  }
  if (program === "curl" || program === "wget")
    return fetchRead(
      program,
      args,
      words.slice(0, index).some((word) => /^(?:http|https|all|ftp)_proxy=/i.test(word)),
    );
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
  if (args[subcommand] !== "clone" && args[subcommand] !== "fetch") return;
  // A configured remote name is not evidence of fetching a new repository.
  const host = args
    .slice(subcommand + 1)
    .map(remoteHost)
    .find((one) => one !== undefined);
  return host === undefined ? undefined : { host };
}

export function shellOutsideRead(
  command: string | ReadonlyArray<string> | null | undefined,
  allowShellWrapper = true,
): { readonly host: string | undefined } | undefined {
  if (typeof command !== "string")
    return command == null ? undefined : readFrom(command, allowShellWrapper);
  let words: Array<string> = [];
  for (const [word] of shellCommandWords(command)) {
    if (word === "\\\n") continue;
    if (/^[;&|()\n]$/.test(word)) {
      const read = readFrom(words, allowShellWrapper);
      if (read !== undefined) return read;
      words = [];
    } else {
      words.push(singleQuotedShellScript(word) ?? unquoteShellWord(word));
    }
  }
  return readFrom(words, allowShellWrapper);
}
