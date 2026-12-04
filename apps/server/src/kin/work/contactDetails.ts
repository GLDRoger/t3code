import { KIN_CONTACT_DETAILS_MAX, KinChatError, kinEmailOk } from "@t3tools/contracts";

import type { FieldValue, FieldValues } from "./lists.ts";

/**
 * A contact's emails and phones. `email` and `phone` stay the main one, read everywhere as
 * before; `emails` and `phones` hold every one in order, main first, only when there are two or
 * more, so a contact with one of each is stored as it always was.
 */
const KINDS = [
  { one: "email", all: "emails", same: (text: string) => text.toLowerCase(), noun: "emails" },
  { one: "phone", all: "phones", same: (text: string) => text, noun: "phone numbers" },
] as const;

const cleaned = (list: ReadonlyArray<unknown>, same: (text: string) => string) => {
  const seen = new Set<string>();
  return list.flatMap((item) => {
    const text = typeof item === "string" ? item.trim() : "";
    if (text === "" || seen.has(same(text))) return [];
    seen.add(same(text));
    return [text];
  });
};

type ContactFields = Readonly<Record<string, FieldValue | null>>;

/** Every email or phone stored on a contact, main first. */
export const contactAll = (
  fields: ContactFields,
  kind: "email" | "phone",
): ReadonlyArray<string> => {
  const all = fields[`${kind}s`];
  if (Array.isArray(all) && all.length > 0) return all;
  const one = fields[kind];
  return typeof one === "string" ? [one] : [];
};

export const contactEmailsOk = (stored: FieldValues, wanted: ContactFields) => {
  const before = new Set(contactAll(stored, "email").map((email) => email.trim().toLowerCase()));
  return contactAll(wanted, "email").every(
    (email) => kinEmailOk(email) || before.has(email.toLowerCase()),
  );
};

/**
 * The contact fields to write, from what is stored and what was given: a list wins over the
 * single field, a single one replaces the main one, and clearing it makes the next one main.
 */
export const contactFields = (
  stored: FieldValues,
  given: ContactFields,
): ContactFields | KinChatError => {
  const out: Record<string, FieldValue | null> = { ...given };
  for (const kind of KINDS) {
    const list = given[kind.all];
    const one = given[kind.one];
    if (list === undefined && one === undefined) continue;
    const before = contactAll(stored, kind.one);
    const wanted = Array.isArray(list)
      ? list
      : list === null
        ? typeof one === "string"
          ? [one]
          : []
        : one === null
          ? before.slice(1)
          : [one, ...before.slice(1)];
    const all = cleaned(wanted, kind.same);
    if (all.length > KIN_CONTACT_DETAILS_MAX)
      return new KinChatError({
        reason: "invalid_state",
        message: `A contact has at most ${KIN_CONTACT_DETAILS_MAX} ${kind.noun}.`,
      });
    out[kind.one] = all[0] ?? null;
    out[kind.all] = all.length > 1 ? all : null;
  }
  return out;
};

/** The sensitive fields a contact has: `emails` and `phones` only where it holds several. */
export const contactSensitive = (keys: ReadonlyArray<string>, fields: FieldValues) =>
  keys.filter((key) => (key !== "emails" && key !== "phones") || fields[key] !== undefined);
