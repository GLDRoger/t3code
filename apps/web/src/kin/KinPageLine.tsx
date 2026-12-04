import type { ComponentProps } from "react";

import { cn } from "../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";

/** Marks the chat composer, where focus lands when a keyboard press clears a page line. */
export const KIN_COMPOSER_ATTRIBUTE = "data-kin-composer";

/**
 * After a keyboard press on `pressed` makes its page line go away: the composer if one is on
 * screen, else the page's main region. Leaves focus alone if it has already moved elsewhere.
 */
export function focusAfterPageLine(pressed: HTMLElement) {
  const at = document.activeElement;
  if (at !== null && at !== document.body && at !== pressed) return;
  const composer = document.querySelector<HTMLElement>(`[${KIN_COMPOSER_ATTRIBUTE}]`);
  if (composer !== null) return composer.focus();
  const main = document.querySelector<HTMLElement>('main[data-slot="sidebar-inset"]');
  if (main === null) return;
  // Focusable for this one move only, so clicks on the page never focus it.
  main.setAttribute("tabindex", "-1");
  main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
  main.focus();
}

/** One quiet line across the top of the Kin page, read out politely and never focused. */
export function KinPageLine(props: Omit<ComponentProps<"p">, "className" | "role">) {
  return (
    <p
      role="status"
      // Clears the floating sidebar toggle wherever the page header below makes room for it.
      className={cn(
        "shrink-0 border-b border-border px-4 py-1.5 text-center text-xs text-muted-foreground",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
      {...props}
    />
  );
}
