import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

/** T3's sidebar row words ("now", "5m", "2h", "3d"); the phone row says "<1m" for "now". */
export function kinChatRowWords(
  parts: { readonly value: string; readonly suffix: string | null },
  resolve: MessageResolver,
): string {
  return parts.suffix === null ? resolve(msg({ context: "relative time" })`now`) : parts.value;
}
