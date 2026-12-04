// Literal shell words, without evaluating expansions. Keep offsets for display-only edits.
const PART =
  /\d*[<>]&(?:\d+|-)(?=$|[\s;&|()<>])|(?:[^\s'"\\;&|()\x60]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+|[;&|()\x60\n]|[^\s]/g;

export function shellCommandWords(command: string) {
  return command.matchAll(PART);
}

export function unquoteShellWord(word: string) {
  return word.replace(/^(["'])([\s\S]*)\1$/, "$2");
}

export const isShellCommand = (word: string) => /(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(word);
export const isShellCommandFlag = (word: string) => /^-[a-z]*c[a-z]*$/i.test(word);

export function singleQuotedShellScript(word: string) {
  return /^'(?:[^']|'\\'')*'$/.test(word) ? word.slice(1, -1).replaceAll("'\\''", "'") : undefined;
}

export const isShellCommandBreak = (word: string) => /^[;&|()\x60\n]$/.test(word);

const QUOTED_PARTS = /'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]/g;
const SUBSTITUTION_START = /\\[\s\S]|\$\(|\x60/g;

export function* doubleQuotedShellSubstitutions(word: string) {
  if (!word.includes('"') || !(word.includes("$(") || word.includes("\x60"))) return;
  for (const [part] of word.matchAll(QUOTED_PARTS)) {
    if (part[0] !== '"') continue;
    const start = new RegExp(SUBSTITUTION_START);
    let match;
    while ((match = start.exec(part)) !== null) {
      if (match[0][0] === "\\") continue;
      const end = part.indexOf(match[0] === "$(" ? ")" : "\x60", start.lastIndex);
      if (end < 0) break;
      yield part.slice(start.lastIndex, end);
      start.lastIndex = end + 1;
    }
  }
}
