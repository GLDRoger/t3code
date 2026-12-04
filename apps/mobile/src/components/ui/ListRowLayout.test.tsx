import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: { fontScale: 1, label: {} as Record<string, unknown> },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: mocks.fontScale }),
  View: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./AppText", () => ({
  AppText: ({ children, ...props }: { children?: ReactNode; textRole?: string }) => {
    if (props.textRole === "body") mocks.label = props;
    return <>{children}</>;
  },
}));

import { ListRowLayout } from "./ListRowLayout";

const labelAt = (fontScale: number, labelWholeWords?: boolean) => {
  mocks.fontScale = fontScale;
  renderToStaticMarkup(
    <ListRowLayout label="  Mail   rules  " labelWholeWords={labelWholeWords} />,
  );
  const { numberOfLines, adjustsFontSizeToFit } = mocks.label;
  return { numberOfLines, adjustsFontSizeToFit };
};

const free = { numberOfLines: undefined, adjustsFontSizeToFit: undefined };

it("keeps a whole-words label free at the default text size or without the flag", () => {
  expect(labelAt(1, true)).toEqual(free);
  expect(labelAt(2, false)).toEqual(free);
  expect(labelAt(2)).toEqual(free);
});

it("gives a whole-words label one line per word above the default text size", () => {
  const perWord = { numberOfLines: 2, adjustsFontSizeToFit: true };
  expect(labelAt(1.0001, true)).toEqual(perWord);
  expect(labelAt(2, true)).toEqual(perWord);
});
