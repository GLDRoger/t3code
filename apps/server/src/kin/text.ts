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
