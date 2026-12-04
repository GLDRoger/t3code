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
    return { host: args.map(webHost).find((host) => host !== undefined) };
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
