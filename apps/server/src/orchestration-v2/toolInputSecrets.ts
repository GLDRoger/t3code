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

const shellExpansion = /[$<>]\(|\x60/;
const embeddedSecret =
  /((?:authorization:(?:[ \t]|\\[ \t])*(?:bearer|token|basic)|(?:private-token|x-api-key):)(?:[ \t]|\\[ \t])*)([^"'\\\s][^"'\s]*)|([a-z][a-z0-9+.-]{0,20}:\/\/[^:/@"'\s]+:)([^/@"'\s]+)@|([?&](?:apikey|api_key|access_token|token)=)([^&#"'\\\s]+)/gi;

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
  let program: string | undefined;
  let wrapper: "flag" | "script" | undefined;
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
  const splice = (from: number, to: number, replacement: string) => {
    chunks.push(original(end, from), replacement);
    end = to;
  };
  for (const match of shellCommandWords(command)) {
    const word = match[0];
    if (word === "\\\n") continue;
    const redact = (from: number, to = word.length, preserveQuotes = false) => {
      const value = word.slice(from, to);
      const join = command[match.index + to];
      if (
        shellExpansion.test(value) ||
        (to === word.length && (join === "`" || (join === "(" && /[$<>]$/.test(value))))
      )
        return;
      if (preserveQuotes && unquoteShellWord(value) !== value) {
        from++;
        to--;
      }
      const start = match.index + from;
      if (start < end || from === to) return;
      splice(start, match.index + to, REDACTED);
    };
    const redactUserPassword = (from: number) => {
      const value = word.slice(from);
      const unquoted = unquoteShellWord(value);
      const colon = unquoted.indexOf(":");
      if (colon < 0 || colon === unquoted.length - 1) return;
      const quote = value === unquoted ? 0 : 1;
      redact(from + quote + colon + 1, word.length - quote, quote === 0);
    };
    if (isShellCommandBreak(word)) {
      program = undefined;
      wrapper = undefined;
      pending = undefined;
      declaration = false;
      sudo = false;
    } else if (pending !== undefined) {
      if (pending === "secret") redact(0, word.length, true);
      else if (pending === "user") redactUserPassword(0);
      pending = undefined;
    } else {
      if (wrapper === "script") {
        wrapper = undefined;
        if (/^"(?:[^"\\]|\\[\s\S])*"$/.test(word)) {
          const raw = word.slice(1, -1);
          const safe = redactDoubleQuotedScript(raw);
          if (safe !== raw) splice(match.index + 1, match.index + word.length - 1, safe);
          continue;
        }
        const script = singleQuotedShellScript(word);
        if (script !== undefined) {
          const safe = redactCommandSecrets(script, false);
          if (safe !== script)
            splice(
              match.index,
              match.index + word.length,
              "'" + safe.replaceAll("'", "'\\''") + "'",
            );
          continue;
        }
      } else if (wrapper === "flag") {
        wrapper = isShellCommandFlag(word) ? "script" : undefined;
      }
      const assignment = /^([a-z_][a-z0-9_]*)=(.*)$/is.exec(word);
      const option = unquoteShellWord(word);
      const flag = /^(--(?:password|token))(?:=(.*))?$/s.exec(word);
      if (program === undefined && assignment !== null && isSecretKey(assignment[1]!)) {
        redact(assignment[1]!.length + 1, word.length, true);
      } else if (option === "--password" || option === "--token") {
        pending = "secret";
      } else if (flag !== null) {
        if (flag[2] === undefined) pending = "secret";
        else if (flag[2] !== "") redact(flag[1]!.length + 1, word.length, true);
      } else if (program === "mysql" && word.startsWith("-p") && word.length > 2) {
        redact(2, word.length, true);
      } else if (program === "curl") {
        if (option === "-u" || option === "--user") pending = "user";
        else if (word.startsWith("-u")) redactUserPassword(2);
        else if (word.startsWith("--user=")) redactUserPassword(7);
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
          if (allowWrapper && name !== undefined && isShellCommand(name)) wrapper = "flag";
        }
      }
      const scheme = word.indexOf("://");
      const queryStart = scheme < 0 ? -1 : word.indexOf("?", scheme + 3);
      const fragment = scheme < 0 ? -1 : word.indexOf("#", scheme + 3);
      let hasExpansion: boolean | undefined;
      for (const {
        index,
        1: header,
        2: credential,
        3: url,
        4: password,
        5: param,
        6: value,
      } of word.matchAll(embeddedSecret)) {
        if (header !== undefined && (hasExpansion ??= shellExpansion.test(word))) continue;
        if (
          param !== undefined &&
          (queryStart < 0 || index < queryStart || (fragment >= 0 && index > fragment))
        )
          continue;
        const from = index + (header ?? url ?? param)!.length;
        redact(from, from + (credential ?? password ?? value)!.length);
      }
    }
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
