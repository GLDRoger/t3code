import { createContext } from "react";

/**
 * Keeps a card's view in sight in a chat. `underSheet` scrolls the chat so a point on screen
 * (`bottom`, in window coordinates) stays above a half-height sheet and returns how to scroll
 * back; `aboveKeyboard` does the same for a view once the keyboard and composer are up. Absent
 * outside a chat, such as in a sheet.
 */
export interface KinChatReveal {
  readonly underSheet: (bottom: number) => () => void;
  readonly aboveKeyboard: (target: {
    readonly measureInWindow: (
      callback: (x: number, y: number, width: number, height: number) => void,
    ) => void;
  }) => void;
}

export const KinChatRevealContext = createContext<KinChatReveal | null>(null);
