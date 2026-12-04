const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const cutText = (
  text: string,
  max: number,
  {
    mark = "…",
    trimEnd = false,
  }: {
    readonly mark?: string | ((omitted: number) => string);
    readonly trimEnd?: boolean;
  } = {},
): string => {
  if (text.length <= max) return text;
  // Budgets are still UTF-16 units; only the position of the cut may move back.
  const end = text.slice(0, max - (typeof mark === "string" ? mark.length : 0)).length;
  const segments = graphemes.segment(text);
  const boundary = (at: number) => segments.containing(at)?.index ?? at;
  let prefix = text.slice(0, boundary(end));
  let trimmed = trimEnd ? prefix.trimEnd() : prefix;
  while (trimmed.length < prefix.length) {
    prefix = text.slice(0, boundary(trimmed.length));
    trimmed = prefix.trimEnd();
  }
  return prefix + (typeof mark === "string" ? mark : mark(text.length - prefix.length));
};

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
export const cutLine = (text: string, max: number) => cutText(oneLine(text), max);
export const quoteLine = (text: string, max = 80) => `“${cutLine(text, max)}”`;

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
