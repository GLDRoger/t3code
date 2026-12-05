import { capText } from "./text.ts";
import { TextGenerationError } from "@t3tools/contracts";
import { decodeJsonReply } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const operation = "generateStructuredText";

export function isClaudeSignInEnvName(name: string): boolean {
  return (
    name.startsWith("ANTHROPIC_") ||
    name.startsWith("AWS_") ||
    name.startsWith("CLAUDE_CODE_USE_") ||
    name === "CLOUD_ML_REGION" ||
    name === "HTTPS_PROXY" ||
    name === "HTTP_PROXY" ||
    name === "NO_PROXY" ||
    name === "NODE_EXTRA_CA_CERTS"
  );
}

export function claudeSignInSettings(
  environment: NodeJS.ProcessEnv,
  userSettings: Record<string, unknown> | undefined,
  launchArgSettings: Record<string, unknown> | undefined,
) {
  const { apiKeyHelper } = { ...userSettings, ...launchArgSettings };
  const userEnv = userSettings?.env;
  const launchEnv = launchArgSettings?.env;
  const env = Object.fromEntries(
    Object.entries({
      ...(Predicate.isObject(userEnv) ? userEnv : {}),
      ...(Predicate.isObject(launchEnv) ? launchEnv : {}),
    }).filter(
      (entry): entry is [string, string] =>
        isClaudeSignInEnvName(entry[0]) && typeof entry[1] === "string",
    ),
  );
  const settings =
    typeof apiKeyHelper === "string" && apiKeyHelper.length > 0 ? { apiKeyHelper } : {};
  const sensitive = [settings.apiKeyHelper, ...Object.values(env)];
  return {
    settings,
    environment: {
      ...environment,
      ...env,
      CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    flags: ["--safe-mode", "--setting-sources", "", "--disallowedTools", "mcp__*"],
    exitError: (exitCode: number, cliError: string | undefined) =>
      new TextGenerationError({
        operation,
        detail: `Claude text generation failed with code ${exitCode}${
          cliError && !sensitive.some((value) => value && cliError.includes(value))
            ? `: ${capText(cliError, 160)}`
            : "."
        }`,
      }),
  };
}

export const managedMcpError = () =>
  new TextGenerationError({
    operation,
    detail: "Claude managed MCP configuration prevents tool-free text generation.",
  });

// A subprocess error's cause can include the full command line.
export const redactProcessError = (error: TextGenerationError) =>
  error.cause === undefined ? error : new TextGenerationError({ operation, detail: error.detail });

const decodePlainResult = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ result: Schema.String })),
);

export const decodeReply = <S extends Schema.Top>(outputSchema: S, stdout: string) =>
  decodePlainResult(stdout).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation,
          detail: "Claude CLI returned unexpected output format.",
          cause,
        }),
    ),
    Effect.flatMap(({ result }) => decodeJsonReply({ operation, outputSchema }, "Claude", result)),
  );
