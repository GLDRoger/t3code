import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { parseGoalCommand } from "@t3tools/contracts";

import type { LeadingBlock } from "../../../host/cacheSessions.ts";

export function cachedOpeningPrompt(block: LeadingBlock | undefined, resume: string | undefined) {
  if (block === undefined || resume !== undefined) return undefined;
  return () => {
    let firstBlock: LeadingBlock | undefined = block;
    return (offered: SDKUserMessage): SDKUserMessage => {
      if (firstBlock === undefined) return offered;
      const { content } = offered.message;
      // A /goal must stay an opening string; the session's rules wait.
      if (typeof content === "string" && parseGoalCommand({ text: content }) !== null)
        return offered;
      const leading = firstBlock;
      firstBlock = undefined;
      return {
        ...offered,
        message: {
          ...offered.message,
          content: [
            leading,
            ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
          ],
        },
      };
    };
  };
}
