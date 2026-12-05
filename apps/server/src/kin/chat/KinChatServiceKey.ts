import * as Context from "effect/Context";

import type { KinChatServiceShape } from "./KinChatService.ts";

export type {
  ChoiceAnswerHandler,
  ChoiceDismissHandler,
  ChoiceRefusedHandler,
  ServiceError,
} from "./KinChatService.ts";

/** Key only, so importers that only yield the service skip the 5k-line chat module. */
export class KinChatService extends Context.Service<KinChatService, KinChatServiceShape>()(
  "t3/kin/chat/KinChatServiceKey/KinChatService",
) {}
