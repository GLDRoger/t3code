import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/** The sidebar's mark where it names Avalon Flow or the area you're in: shown, not a home link. */
export function KinSidebarBrand(props: {
  readonly onBackdrop: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] flex h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
        props.onBackdrop ? "text-white" : "text-foreground",
      )}
    >
      {props.children}
    </span>
  );
}
