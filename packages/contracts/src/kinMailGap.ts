import * as Schema from "effect/Schema";

import { formatKinWhen, kinWhenFormat, kinWhenParts, type KinWhenOptions } from "./kinWhen.ts";

const found = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/**
 * How Avalon Flow's look back over a mailbox gap for bills and bank alerts stands. `retrying` is
 * waiting to ask the mailbox again; `stopped` ended before it read every sender. A count is there
 * only for a kind it looked for, and only once it has `done` or `stopped`; null when that catch-up
 * didn't keep counts. Bills counts bill emails queued for reading, not bills read.
 */
export const KinMailGapCatchUp = Schema.Struct({
  state: Schema.Literals(["looking", "retrying", "done", "stopped"]),
  bills: Schema.optional(found),
  bankAlerts: Schema.optional(found),
});
export type KinMailGapCatchUp = typeof KinMailGapCatchUp.Type;

export interface KinMailGap {
  readonly mailbox?: string | undefined;
  readonly from: number;
  readonly to: number;
  readonly catchUp?: KinMailGapCatchUp | undefined;
}
const DAY_MS = 86_400_000;
const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const both = (parts: ReadonlyArray<string>) => parts.join(" and ");

/**
 * When a gap was, one way everywhere: "26–28 Nov", "28 Nov – 2 Dec", "26 Nov, 09:40–11:10" or
 * "17 Dec, 19:42 – 18 Dec, 10:42". Joined here, not by Intl, whose date-time joiner differs by engine.
 */
function kinMailGapWhen(from: number, to: number, options: KinWhenOptions = {}): string {
  const zone = options.zone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = (at: number) => formatKinWhen(at, "date", options);
  const time = (at: number) => formatKinWhen(at, "time", options);
  const [start, end] = [kinWhenParts(from, zone), kinWhenParts(to, zone)];
  if (to - from < DAY_MS)
    return start.isoDay === end.isoDay
      ? `${day(from)}, ${time(from)}–${time(to)}`
      : `${day(from)}, ${time(from)} – ${day(to)}, ${time(to)}`;
  if (start.year !== end.year || start.month !== end.month) return `${day(from)} – ${day(to)}`;
  const parts = kinWhenFormat("date", options).formatToParts(from);
  const dayOf = (at: number) =>
    kinWhenFormat("date", options)
      .formatToParts(at)
      .find((part) => part.type === "day")?.value ?? "";
  return parts.findIndex((part) => part.type === "day") <
    parts.findIndex((part) => part.type === "month")
    ? `${dayOf(from)}–${day(to)}`
    : `${day(from)}–${dayOf(to)}`;
}

/** What became of a gap's mail, as true as the catch-up's state lets it say, most telling first. */
function after(catchUp: KinMailGapCatchUp | undefined) {
  const sought = both([
    ...(catchUp?.bills === undefined ? [] : ["bills"]),
    ...(catchUp?.bankAlerts === undefined ? [] : ["bank alerts"]),
  ]);
  const picked = both([
    ...(catchUp?.bills ? [counted(catchUp.bills, "bill email", "bill emails")] : []),
    ...(catchUp?.bankAlerts ? [counted(catchUp.bankAlerts, "bank alert", "bank alerts")] : []),
  ]);
  // Before it reads each sender it can't know which kinds it will look for, so these name none.
  switch (catchUp?.state) {
    case "looking":
      return "Checking approved senders' mail now; other mail from then hasn't been looked at.";
    case "retrying":
      return "Still trying to check approved senders' mail; other mail from then hasn't been looked at.";
    case "done":
      if (catchUp.bills === null || catchUp.bankAlerts === null)
        return `Looked for ${sought} since; other mail from then wasn't looked at.`;
      if (picked !== "") return `Found ${picked} since; other mail from then wasn't looked at.`;
      if (sought !== "")
        return `Looked for ${sought} since, found none; other mail from then wasn't looked at.`;
      break;
    case "stopped":
      if (picked !== "")
        return `Found ${picked} but couldn't finish, so more may be missed; nothing else from then has been looked at.`;
      return sought === ""
        ? "Couldn't check approved senders' mail; nothing from then has been looked at."
        : `Couldn't finish looking for ${sought}; nothing else from then has been looked at.`;
  }
  return "Nothing from then has been looked at.";
}

/**
 * The one sentence for a stretch Avalon Flow couldn't read a mailbox, wherever it shows. Leave
 * `mailbox` out where the row already names it (Home, Tasks, the brief's `about`).
 */
export function kinMailGapText(gap: KinMailGap, options: KinWhenOptions = {}): string {
  const when = kinMailGapWhen(gap.from, gap.to, options);
  const lead =
    gap.mailbox === undefined
      ? `Not read ${when}.`
      : `Couldn't read ${gap.mailbox.replace(/\s+/g, " ").trim().slice(0, 280)} ${when}.`;
  return `${lead} ${after(gap.catchUp)}`;
}
