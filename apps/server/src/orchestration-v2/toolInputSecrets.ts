import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import {
  isShellCommand,
  isShellCommandBreak,
  isShellCommandFlag,
  shellCommandWords,
  singleQuotedShellScript,
  unquoteShellWord,
} from "../shellCommandWords.ts";

const REDACTED = "[REDACTED]";
const isSecretKey = (key: string) => {
  const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return /(?:authorization|apikey|token|password|secret|pin|otp)$/.test(normalized);
};

export const redactSecretArguments = (value: unknown, depth = 0): unknown => {
  if (value === null || typeof value !== "object" || depth > 32) return value;
  if (Array.isArray(value)) {
    const next = value.map((one) => redactSecretArguments(one, depth + 1));
    return next.every((one, index) => one === value[index]) ? value : next;
  }
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(value).map(([key, nested]) => {
      const kept =
        isSecretKey(key) && nested !== null && nested !== undefined && typeof nested !== "boolean"
          ? REDACTED
          : redactSecretArguments(nested, depth + 1);
      if (kept !== nested) changed = true;
      return [key, kept];
    }),
  );
  return changed ? next : value;
};

const secretValue = (value: string) => {
  const quote = value[0];
  return value.length > 1 && (quote === "'" || quote === '"') && value.endsWith(quote)
    ? quote + REDACTED + quote
    : REDACTED;
};

const redactUserPassword = (word: string) => {
  const value = unquoteShellWord(word);
  const colon = value.indexOf(":");
  if (colon < 0 || colon === value.length - 1) return word;
  const prefix = value.slice(0, colon + 1);
  return value === word
    ? prefix + secretValue(value.slice(colon + 1))
    : word[0] + prefix + REDACTED + word.at(-1);
};

function redactDoubleQuotedScript(raw: string) {
  const offsets = [0];
  const chars: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && /["\\$\x60]/.test(raw[i + 1] ?? "")) i++;
    chars.push(raw[i]!);
    offsets.push(i + 1);
  }
  return redactCommandSecrets(chars.join(""), false, { raw, offsets });
}

function redactCommandSecrets(
  command: string,
  allowWrapper = true,
  doubleQuoted?: { readonly raw: string; readonly offsets: ReadonlyArray<number> },
): string {
  if (allowWrapper) {
    const [program, flag, argument] = shellCommandWords(command);
    if (
      program !== undefined &&
      isShellCommand(unquoteShellWord(program[0])) &&
      flag !== undefined &&
      isShellCommandFlag(flag[0]) &&
      argument !== undefined
    ) {
      const word = argument[0];
      if (/^"(?:[^"\\]|\\[\s\S])*"$/.test(word)) {
        const raw = word.slice(1, -1);
        const safe = redactDoubleQuotedScript(raw);
        if (safe !== raw)
          return (
            command.slice(0, argument.index + 1) +
            safe +
            command.slice(argument.index + word.length - 1)
          );
      } else {
        const script = singleQuotedShellScript(word);
        if (script !== undefined) {
          const safe = redactCommandSecrets(script, false);
          if (safe !== script)
            return (
              command.slice(0, argument.index) +
              "'" +
              safe.replaceAll("'", "'\\''") +
              "'" +
              command.slice(argument.index + word.length)
            );
        }
      }
    }
  }

  let program: string | undefined;
  let pending: "secret" | "user" | "sudo-option" | undefined;
  let declaration = false;
  let sudo = false;
  let end = 0;
  const chunks: string[] = [];
  const original = (from: number, to?: number) =>
    doubleQuoted === undefined
      ? command.slice(from, to)
      : doubleQuoted.raw.slice(
          doubleQuoted.offsets[from],
          to === undefined ? undefined : doubleQuoted.offsets[to],
        );
  for (const match of shellCommandWords(command)) {
    const word = match[0];
    if (word === "\\\n") continue;
    let safe = word;
    if (isShellCommandBreak(word)) {
      program = undefined;
      pending = undefined;
      declaration = false;
      sudo = false;
    } else if (pending !== undefined) {
      if (pending === "secret") safe = secretValue(word);
      else if (pending === "user") safe = redactUserPassword(word);
      pending = undefined;
    } else {
      const assignment = /^([a-z_][a-z0-9_]*)=(.+)$/is.exec(word);
      const flag = /^(--(?:password|token))(?:=(.*))?$/s.exec(word);
      if (program === undefined && assignment !== null && isSecretKey(assignment[1]!)) {
        safe = assignment[1] + "=" + secretValue(assignment[2]!);
      } else if (flag !== null) {
        if (flag[2] === undefined) pending = "secret";
        else if (flag[2] !== "") safe = flag[1] + "=" + secretValue(flag[2]);
      } else if (program === "mysql" && word.startsWith("-p") && word.length > 2) {
        safe = "-p" + secretValue(word.slice(2));
      } else if (program === "curl") {
        if (word === "-u" || word === "--user") pending = "user";
        else if (word.startsWith("-u")) safe = "-u" + redactUserPassword(word.slice(2));
        else if (word.startsWith("--user=")) safe = "--user=" + redactUserPassword(word.slice(7));
      }
      if (program === undefined && assignment === null && !declaration) {
        const name = unquoteShellWord(word).split("/").at(-1);
        if (name === "sudo") {
          sudo = true;
        } else if (sudo && word.startsWith("-")) {
          if (
            /^(?:-[ughpCDRT]|--(?:user|group|host|prompt|close-from|chdir|chroot|command-timeout))$/.test(
              word,
            )
          )
            pending = "sudo-option";
        } else if (
          name === "export" ||
          name === "declare" ||
          name === "readonly" ||
          name === "local"
        ) {
          declaration = true;
        } else if (name !== "env" && name !== "command" && name !== "exec") {
          program = name;
        }
      }
      safe = safe
        .replace(
          /(authorization:(?:[ \t]|\\[ \t])*(?:bearer|token|basic)(?:[ \t]|\\[ \t])*)[^"'\\\s][^"'\s]*/gi,
          "$1" + REDACTED,
        )
        .replace(
          /([a-z][a-z0-9+.-]{0,20}:\/\/[^:/@"'\s]+:)[^/@"'\s]+(@)/gi,
          "$1" + REDACTED + "$2",
        );
    }
    if (safe === word) continue;
    chunks.push(
      original(end, match.index),
      doubleQuoted === undefined ? safe : safe.replace(/["\\$\x60]/g, "\\$&"),
    );
    end = match.index + word.length;
  }
  return end === 0 ? original(0) : chunks.join("") + original(end);
}

export function redactToolInputSecrets(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "command_execution") {
    const input = redactCommandSecrets(item.input);
    return input === item.input ? item : { ...item, input };
  }
  if (
    item.type === "approval_request" &&
    item.requestKind === "command" &&
    item.prompt !== undefined
  ) {
    const prompt = redactCommandSecrets(item.prompt);
    return prompt === item.prompt ? item : { ...item, prompt };
  }
  if (item.type !== "dynamic_tool") return item;
  const input = redactSecretArguments(item.input);
  if (Predicate.isObject(input) && typeof input.command === "string") {
    const command = redactCommandSecrets(input.command);
    if (command !== input.command) return { ...item, input: { ...input, command } };
  }
  return input === item.input ? item : { ...item, input };
}
