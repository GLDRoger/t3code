import { KinChatError } from "@t3tools/contracts";

export const streamBehind = new KinChatError({
  reason: "unavailable",
  message: "Too many changes waiting. Resume from the last received number.",
});
