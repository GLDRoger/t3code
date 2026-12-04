import { useWindowDimensions } from "react-native";

/**
 * Above the default text size a Kin row grows to more lines rather than cut a name or a date to
 * nothing; at the default size it keeps its line caps.
 */
export function useKinTextGrows(): boolean {
  return useWindowDimensions().fontScale > 1;
}

/** A line cap that lifts when the text is set larger than the default. */
export function kinLines(lines: number, grows: boolean): number | undefined {
  return grows ? undefined : lines;
}

/** Above the default text size, one line per word: a word wider than its line shrinks to fit. */
export function kinWholeWords(text: string, grows: boolean) {
  return grows
    ? { numberOfLines: text.trim().split(/\s+/).length, adjustsFontSizeToFit: true }
    : {};
}
