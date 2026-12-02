import { type RefObject, useEffect, useEffectEvent } from "react";

import { isEditableFocused } from "~/lib/editableFocus";
import { isInSideChatPane } from "~/lib/sideChatPane";

const OVERLAYS =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]';

/**
 * Digit keys 1-9 pick the option at that position while `enabled`. Without a `scope` they listen
 * across the page; with one, only while focus is inside it, so several lists can be open at once.
 */
export function useOptionDigitKeys(input: {
  readonly enabled: boolean;
  readonly optionCount: number;
  readonly onSelect: (optionIndex: number) => void;
  /** The 0 key, for a list that offers a row for it. */
  readonly onZero?: (() => void) | undefined;
  readonly scope?: RefObject<HTMLElement | null> | undefined;
}) {
  const { enabled, optionCount, scope } = input;
  const hasZero = input.onZero !== undefined;
  const select = useEffectEvent(input.onSelect);
  const zero = useEffectEvent(() => input.onZero?.());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes a document keydown listener for digit shortcuts while the options are answerable
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      const outside = scope
        ? !(target instanceof Node && scope.current?.contains(target))
        : isInSideChatPane(target) ||
          (target instanceof HTMLElement && target.closest(OVERLAYS) !== null);
      if (outside || isEditableFocused(target)) return;
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit > 9 || digit > optionCount) return;
      if (digit < 1 && !(digit === 0 && hasZero)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (digit === 0) zero();
      else select(digit - 1);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [enabled, hasZero, optionCount, scope]);
}
