import * as Schema from "effect/Schema";

import { formatKinWhen, kinWhenParts, type KinWhenOptions } from "./kinWhen.ts";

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
  readonly mailbox: string;
  readonly from: number;
  readonly to: number;
  readonly catchUp?: KinMailGapCatchUp | undefined;
}

const DAY_MS = 86_400_000;
const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const both = (parts: ReadonlyArray<string>) => parts.join(" and ");

/** When a gap was: days for a day or longer, else times as well. */
function span(gap: KinMailGap, options: KinWhenOptions) {
  if (gap.to - gap.from >= DAY_MS)
    return `from ${formatKinWhen(gap.from, "date", options)} to ${formatKinWhen(gap.to, "date", options)}`;
  const zone = options.zone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (kinWhenParts(gap.from, zone).isoDay === kinWhenParts(gap.to, zone).isoDay)
    return `on ${formatKinWhen(gap.from, "date", options)} from ${formatKinWhen(gap.from, "time", options)} to ${formatKinWhen(gap.to, "time", options)}`;
  return `from ${formatKinWhen(gap.from, "dateTime", options)} to ${formatKinWhen(gap.to, "dateTime", options)}`;
}

/** What became of a gap's mail, as true as the catch-up's state lets it say. */
function after(catchUp: KinMailGapCatchUp | undefined, period: string) {
  const sought = both([
    ...(catchUp?.bills === undefined ? [] : ["bills"]),
    ...(catchUp?.bankAlerts === undefined ? [] : ["bank alerts"]),
  ]);
  const picked = both([
    ...(catchUp?.bills ? [counted(catchUp.bills, "bill email", "bill emails")] : []),
    ...(catchUp?.bankAlerts ? [counted(catchUp.bankAlerts, "bank alert", "bank alerts")] : []),
  ]);
  switch (catchUp?.state) {
    case "looking":
      return `It's now looking for bills and bank alerts from then; other mail from ${period} hasn't been looked at.`;
    case "retrying":
      return `It's still trying to look for bills and bank alerts from then; other mail from ${period} hasn't been looked at.`;
    case "done":
      if (catchUp.bills === null || catchUp.bankAlerts === null)
        return `It has since looked for ${sought} from then; other mail from ${period} wasn't looked at.`;
      if (picked !== "")
        return `It has since found ${picked} from then; other mail from ${period} wasn't looked at.`;
      if (sought !== "")
        return `It has since looked for ${sought} from then and found none; other mail from ${period} wasn't looked at.`;
      break;
    case "stopped":
      return picked === ""
        ? `It couldn't finish looking for bills and bank alerts from then, so mail from ${period} hasn't been looked at.`
        : `It found ${picked} from then but couldn't finish looking, so some mail from ${period} hasn't been looked at.`;
  }
  return `Mail from ${period} hasn't been looked at.`;
}

/**
 * The one sentence for a stretch Avalon Flow couldn't read a mailbox, wherever it shows: the
 * mailbox, when, and what has been done about its mail since.
 */
export function kinMailGapText(gap: KinMailGap, options: KinWhenOptions = {}): string {
  const mailbox = gap.mailbox.replace(/\s+/g, " ").trim().slice(0, 280);
  const period = gap.to - gap.from >= DAY_MS ? "those days" : "that time";
  return `Avalon Flow couldn't read ${mailbox} ${span(gap, options)}. ${after(gap.catchUp, period)}`;
}
