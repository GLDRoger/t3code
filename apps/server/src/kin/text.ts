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
  const prefix = text.slice(0, max - (typeof mark === "string" ? mark.length : 0));
  return (
    (trimEnd ? prefix.trimEnd() : prefix) +
    (typeof mark === "string" ? mark : mark(text.length - prefix.length))
  );
};

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
export const cutLine = (text: string, max: number) => cutText(oneLine(text), max);
export const quoteLine = (text: string, max = 80) => `“${cutLine(text, max)}”`;
