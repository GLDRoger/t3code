import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { deriveServerPaths } from "../../config.ts";
import { expandHomePath, resolveBaseDir } from "../../os-jank.ts";

class RescueExit extends Schema.TaggedError<RescueExit, { readonly brand: unique symbol }>()(
  "RescueExit",
  { code: Schema.Int },
) {
  override readonly [Runtime.errorReported] = true;
  override get [Runtime.errorExitCode]() {
    return this.code;
  }
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const settings = {
  mode: Argument.Literals("mode", ["plan", "land"]).pipe(Argument.withDefault("plan")),
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription(
      "Directory containing statev2.sqlite; defaults to the configured server state.",
    ),
    Flag.optional,
  ),
  org: Flag.String("org").pipe(Flag.optional),
  agent: Flag.String("agent").pipe(
    Flag.withDescription("Lead ID or kin/shadow/<lead-id>; omit if only one matches."),
    Flag.optional,
  ),
  fingerprint: Flag.String("plan-fingerprint").pipe(Flag.optional),
  json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
};

export const shadowRescueCommand = Command.make("shadow-rescue", settings).pipe(
  Command.withDescription(
    "Preview or land one rescue of pre-cut-over shadow notes. Landing requires the server to be stopped.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { runShadowRescue, formatShadowPlan, ShadowRescueRefused } = yield* Effect.promise(
        () => import("../memory/shadowRescue.ts"),
      );
      const { configuredDirectMainPush } = yield* Effect.promise(
        () => import("../memory/MemoryConfig.ts"),
      );
      let publishMode: "direct" | "pull-request" | undefined;
      const execute = Effect.gen(function* () {
        const directMainPush = yield* configuredDirectMainPush;
        publishMode = directMainPush ? "direct" : "pull-request";
        if (!flags.json) yield* Console.log(`Memory write mode: ${publishMode}`);
        const fingerprint = Option.getOrUndefined(flags.fingerprint);
        if (
          flags.mode === "land"
            ? !/^[0-9a-f]{20}$/.test(fingerprint ?? "")
            : fingerprint !== undefined
        )
          return yield* new ShadowRescueRefused({
            reason: "Land requires --plan-fingerprint from plan; plan takes no fingerprint.",
          });
        const home = yield* Config.String("T3CODE_HOME").pipe(Config.option);
        const devUrl = yield* Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option);
        const stateDir = Option.isSome(flags.stateDir)
          ? yield* expandHomePath(flags.stateDir.value)
          : (yield* deriveServerPaths(
              yield* resolveBaseDir(Option.getOrUndefined(home)),
              Option.getOrUndefined(devUrl),
              { baseDirIsExplicit: Option.isSome(home) },
            )).stateDir;
        const preview = yield* runShadowRescue({
          stateDir,
          org: Option.getOrUndefined(flags.org),
          agent: Option.getOrUndefined(flags.agent),
          fingerprint,
          directMainPush,
        });
        yield* Console.log(
          flags.json ? yield* encodeJson({ publishMode, ...preview }) : formatShadowPlan(preview),
        );
      });
      const exit = yield* Effect.exit(
        execute.pipe(Effect.provide(Logger.layer([], { mergeWithExisting: false }))),
      );
      if (exit._tag === "Success") return;
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
      const detail =
        failure?._tag === "ShadowRescueRefused"
          ? failure.reason
          : failure?._tag === "MemorySyncConflict"
            ? failure.reason
            : failure?._tag === "MemorySecretBlocked" || failure?._tag === "KinSecretScanError"
              ? "The memory secret scan blocked this operation."
              : undefined;
      const message =
        detail ??
        "Rescue failed reading the state, checking the repository, or publishing. Verify the host settings and run plan again.";
      yield* Console.error(
        flags.json
          ? yield* encodeJson({ publishMode, error: message, refused: detail !== undefined })
          : message,
      );
      return yield* new RescueExit({ code: detail === undefined ? 1 : 2 });
    }),
  ),
);
