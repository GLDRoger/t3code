import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { HOUR_MS } from "../../../durations.ts";

const readCounts = (message: SDKMessage) => {
  if (
    message.type !== "stream_event" ||
    message.parent_tool_use_id !== null ||
    message.event?.type !== "message_start"
  )
    return undefined;
  const usage = message.event.message?.usage;
  if (usage == null) return undefined;
  return {
    read: usage?.cache_read_input_tokens ?? 0,
    written: usage?.cache_creation_input_tokens ?? 0,
    input: usage?.input_tokens ?? 0,
  };
};

export const claudePromptCache = { lifetimeMs: HOUR_MS, readCounts };
