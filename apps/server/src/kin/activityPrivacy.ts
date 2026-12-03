import {
  isKinLeadProjectId,
  type OrchestrationV2AppThreadLineage,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { KinEnabled } from "./KinEnabled.ts";

export const isPrivateId = (id: ThreadId) =>
  id.startsWith("kin:") || id.startsWith("kin-shared:") || id.startsWith("kin-dream:");

const isPrivateKinActivity = (
  id: ThreadId,
  thread?: { readonly projectId: ProjectId; readonly lineage: OrchestrationV2AppThreadLineage },
) =>
  isPrivateId(id) ||
  (thread !== undefined &&
    (isKinLeadProjectId(thread.projectId) ||
      thread.projectId.startsWith("kin-dream:") ||
      isPrivateId(thread.lineage.rootThreadId) ||
      (thread.lineage.parentThreadId !== null && isPrivateId(thread.lineage.parentThreadId))));

export const activityPrivacy = Effect.map(KinEnabled, ({ enabled }) => ({
  hideUnknown: enabled,
  isPrivateThread: enabled ? isPrivateKinActivity : () => false,
}));
