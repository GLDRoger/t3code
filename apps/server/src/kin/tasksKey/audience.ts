import { AuthKinTasksScope, type AuthEnvironmentScope } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** True only inside the tasks endpoint's own check of a key; everywhere else a key is no session. */
export class TasksKeyAudience extends Context.Reference<boolean>("kin/tasksKey/TasksKeyAudience", {
  defaultValue: () => false,
}) {}

export const isTasksKey = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  scopes.includes(AuthKinTasksScope);

export const allowsGeneralSession = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  !isTasksKey(scopes);

export const allowsSessionToken = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  allowsGeneralSession(scopes) ? Effect.succeed(true) : TasksKeyAudience;
