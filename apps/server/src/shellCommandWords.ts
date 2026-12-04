// Literal shell words, without evaluating expansions. Keep offsets for display-only edits.
const PART = /(?:[^\s'"\\;&|()]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+|[;&|()\n]|[^\s]/g;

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
