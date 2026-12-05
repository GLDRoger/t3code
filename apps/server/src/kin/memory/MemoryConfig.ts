import { KinOrgId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../config.ts";

/** Every branch Kin pushes memory through; a PR from one is Kin's own and never wakes an agent. */
export const WRITE_BRANCH_PREFIX = "kin/write/";

export class MemoryConfig extends Context.Service<
  MemoryConfig,
  {
    readonly baseDirectory: string;
    readonly defaultBranch?: string;
    readonly botName?: string;
    readonly credentialHelper?: string;
    readonly sshCommand?: string;
    readonly botEmail?: string;
    /**
     * Writes to the default branch land through a pull request, opened as Kin's GitHub App or the
     * owner, unless this is set; then they push directly, which a TRIG-15 ruleset rejects.
     */
    readonly directMainPush?: boolean;
    /**
     * The public t3code commit this server was built from (`KIN_BUILD_COMMIT`, set by the host's
     * update script). The memory repo's `memory-check` is pinned to it when Kin proposes new guard
     * rails; without it Kin proposes none.
     */
    readonly buildCommit?: string;
    readonly repositories: ReadonlyArray<{
      readonly orgId: KinOrgId;
      readonly repoUrl: string;
      readonly path: string;
      /** `owner/name` when `repoUrl` is on github.com; memory PRs go there. */
      readonly githubRepo?: string;
    }>;
  }
>()("t3/kin/memory/MemoryConfig") {}

export class MemoryCredentialConfigError extends Schema.TaggedError<MemoryCredentialConfigError>()(
  "MemoryCredentialConfigError",
  { variable: Schema.Literals(["KIN_MEMORY_CREDENTIAL_HELPER", "KIN_MEMORY_SSH_COMMAND"]) },
) {
  override get message(): string {
    return this.variable === "KIN_MEMORY_CREDENTIAL_HELPER"
      ? "KIN_MEMORY_CREDENTIAL_HELPER must be a git credential helper name or absolute path, not an inline script."
      : "KIN_MEMORY_SSH_COMMAND must be a plain ssh command naming its key file, without shell syntax.";
  }
}

export const githubRepoOf = (repoUrl: string) => {
  try {
    const url = new URL(repoUrl.replace(/^git@github\.com:/i, "ssh://git@github.com/"));
    if (
      (url.protocol !== "https:" && url.protocol !== "ssh:") ||
      !["github.com", "www.github.com"].includes(url.hostname.toLowerCase())
    )
      return undefined;
    return /^\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.pathname)?.[1];
  } catch {
    return undefined;
  }
};

// A helper name or absolute path, never an inline `!` script that could carry the secret itself.
const isCredentialHelperReference = (helper: string) =>
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]*|\/[A-Za-z0-9._/-]+)$/.test(helper);
// Options that run commands, load another config or weaken host checks win over the hardening below.
const sshOverride =
  /(?:^|\s)-(?:[FJSEWw]|o\s*(?:ProxyCommand|ProxyJump|ProxyUseFdpass|LocalCommand|PermitLocalCommand|KnownHostsCommand|Include|StrictHostKeyChecking|UserKnownHostsFile|GlobalKnownHostsFile|IdentityAgent|ControlPath|ControlMaster|RemoteCommand|BatchMode)\b)/i;
/** `ssh` (or an absolute path to it) with plain arguments, so the command names a key, never holds one. */
const isSshCommandReference = (command: string) =>
  /^[A-Za-z0-9 ._/=,:@+-]+$/.test(command) &&
  /^(?:ssh|\/[A-Za-z0-9._/-]*\/ssh)(?:\s|$)/.test(command) &&
  !sshOverride.test(command);

const credential = Effect.fn("MemoryConfig.credential")(function* (
  variable: MemoryCredentialConfigError["variable"],
  valid: (value: string) => boolean,
) {
  const value = yield* Config.option(Config.String(variable));
  if (Option.isSome(value) && !valid(value.value))
    return yield* new MemoryCredentialConfigError({ variable });
  return Option.getOrUndefined(value);
});

export const configuredDirectMainPush = Config.Boolean("KIN_MEMORY_DIRECT_PUSH").pipe(
  Config.withDefault(false),
);

export const layerForState = (
  stateDir: string,
  repositories: ReadonlyArray<{ readonly orgId: KinOrgId; readonly repoUrl: string }>,
  options: { readonly directMainPush?: boolean } = {},
) =>
  Layer.effect(
    MemoryConfig,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      // Only memory git reads these; a server-wide GIT_SSH_COMMAND would reach every agent's git.
      const credentialHelper = yield* credential(
        "KIN_MEMORY_CREDENTIAL_HELPER",
        isCredentialHelperReference,
      );
      const sshCommand = yield* credential("KIN_MEMORY_SSH_COMMAND", isSshCommandReference);
      const directMainPush = options.directMainPush ?? (yield* configuredDirectMainPush);
      const buildCommit = yield* Config.option(Config.String("KIN_BUILD_COMMIT"));
      if (Option.isSome(buildCommit) && !/^[0-9a-f]{40}$/.test(buildCommit.value))
        yield* Effect.logWarning("KIN_BUILD_COMMIT is not a full commit SHA; ignoring it");
      const configured = yield* Effect.forEach(repositories, (repo) =>
        Effect.gen(function* () {
          const githubRepo = githubRepoOf(repo.repoUrl);
          if (githubRepo === undefined)
            yield* Effect.logWarning(
              "Kin memory repository has no GitHub slug; GitHub event exclusion is unavailable",
              { orgId: repo.orgId },
            );
          return {
            ...repo,
            path: encodeURIComponent(repo.orgId),
            ...(githubRepo === undefined ? {} : { githubRepo }),
          };
        }),
      );
      return MemoryConfig.of({
        baseDirectory: path.join(stateDir, "kin"),
        ...(credentialHelper === undefined ? {} : { credentialHelper }),
        ...(sshCommand === undefined ? {} : { sshCommand }),
        directMainPush,
        ...(Option.isSome(buildCommit) && /^[0-9a-f]{40}$/.test(buildCommit.value)
          ? { buildCommit: buildCommit.value }
          : {}),
        repositories: configured,
      });
    }),
  );

export const layer = (
  repositories: ReadonlyArray<{ readonly orgId: KinOrgId; readonly repoUrl: string }>,
  options: { readonly directMainPush?: boolean } = {},
) =>
  Layer.unwrap(
    Effect.map(ServerConfig, ({ stateDir }) => layerForState(stateDir, repositories, options)),
  );

export const configuredRepositories = Config.schema(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ orgId: KinOrgId, repoUrl: Schema.String }))),
  "KIN_MEMORY_REPOSITORIES",
).pipe(Config.withDefault([]));
