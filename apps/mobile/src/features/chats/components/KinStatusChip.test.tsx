import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: (props: { readonly className?: string; readonly children?: ReactNode }) => (
    <div className={props.className}>{props.children}</div>
  ),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (props: {
    readonly textRole?: string;
    readonly className?: string;
    readonly children?: ReactNode;
  }) => (
    <span data-role={props.textRole} className={props.className}>
      {props.children}
    </span>
  ),
}));

import { KinStatusChip } from "./KinStatusChip";

// The classes T3's small Chip drew for these tones before the tones left it.
it("draws each tone with the small chip's layout and its tint", () => {
  expect(
    renderToStaticMarkup(
      <>
        <KinStatusChip tone="success" label="Approved" />
        <KinStatusChip tone="warning" label="Waiting" />
        <KinStatusChip tone="secondary" label="Removed" />
      </>,
    ),
  ).toBe(
    [
      ["bg-adaptive-emerald-500-a12-a16", "text-adaptive-emerald-700-300", "Approved"],
      ["bg-warning", "text-warning-foreground", "Waiting"],
      ["bg-adaptive-neutral-500-a10-a16", "text-adaptive-zinc-600-300", "Removed"],
    ]
      .map(
        ([bg, text, label]) =>
          `<div class="flex-row items-center gap-1.5 rounded-2xl px-3 py-1 ${bg}">` +
          `<span data-role="caption" class="shrink font-t3-medium ${text}">${label}</span></div>`,
      )
      .join(""),
  );
});
