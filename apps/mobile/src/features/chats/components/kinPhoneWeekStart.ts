import { kinWeekStartsOn } from "@t3tools/client-runtime/kin/kinDates";

const WEEKDAY_KEYWORDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * The first day of a month grid's week, 0 = Sunday: the system's own calendar setting, then the
 * region's week data, then Monday. iOS gives `AppleFirstWeekday` as `{ gregorian: 1…7 }` with
 * 1 = Sunday, and its region in `AppleLocale` ("en_GB", or "en_US@rg=gbzzzz"); Android gives a language tag whose
 * region is the phone's and whose `-u-fw-` keyword is its "First day of week" choice.
 */
export function kinSystemWeekStartsOn(system: {
  readonly firstWeekday?: unknown;
  readonly locale?: unknown;
}): number {
  const gregorian =
    typeof system.firstWeekday === "object" && system.firstWeekday !== null
      ? (system.firstWeekday as { readonly gregorian?: unknown }).gregorian
      : undefined;
  if (
    typeof gregorian === "number" &&
    Number.isInteger(gregorian) &&
    gregorian >= 1 &&
    gregorian <= 7
  ) {
    return gregorian - 1;
  }
  if (typeof system.locale !== "string") return 1;
  // ICU spells keywords "en_GB@fw=mon;rg=gbzzzz", BCP 47 "en-GB-u-fw-mon".
  const [base = "", icuKeywords = ""] = system.locale.split("@");
  const tag = base.replaceAll("_", "-");
  const keyword =
    /(?:^|;)fw=([a-z]{3})/i.exec(icuKeywords)?.[1] ??
    /-u(?:-[a-z0-9]{2,8})*?-fw-([a-z]{3})\b/i.exec(tag)?.[1];
  const named = keyword === undefined ? -1 : WEEKDAY_KEYWORDS.indexOf(keyword.toLowerCase());
  if (named !== -1) return named;
  // A region that differs from the language's own rides in a keyword: "en_US@rg=gbzzzz".
  const region = (
    /(?:^|;)rg=([a-z]{2})/i.exec(icuKeywords)?.[1] ??
    /-u(?:-[a-z0-9]{2,8})*?-rg-([a-z]{2})/i.exec(tag)?.[1]
  )?.toUpperCase();
  const regional = region === undefined ? tag : `${tag.split("-")[0]}-${region}`;
  return kinWeekStartsOn(regional) ?? 1;
}
