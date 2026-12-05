import { ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { activityPrivacy, isPrivateId } from "./activityPrivacy.ts";
import { KinEnabled } from "./KinEnabled.ts";

it.effect("marks private thread IDs and inherits privacy on the relay when enabled", () =>
  Effect.gen(function* () {
    for (const enabled of [false, true]) {
      const { isPrivateThread, hideUnknown } = yield* activityPrivacy.pipe(
        Effect.provideService(KinEnabled, { enabled, reportFailure: () => Effect.void }),
      );
      const ordinary = ThreadId.make("kinetics");
      const privateIds = ["kin:chat", "kin-shared:chat", "kin-dream:chat"].map((id) =>
        ThreadId.make(id),
      );
      assert.equal(hideUnknown, enabled);
      assert.isFalse(isPrivateId(ordinary));
      assert.isFalse(isPrivateThread(ordinary));
      for (const id of privateIds) {
        assert.isTrue(isPrivateId(id));
        assert.equal(isPrivateThread(id), enabled);
        assert.equal(
          isPrivateThread(ordinary, {
            projectId: ProjectId.make("project:public"),
            lineage: { parentThreadId: id, rootThreadId: id, relationshipToParent: "subagent" },
          }),
          enabled,
        );
      }
    }
  }),
);
