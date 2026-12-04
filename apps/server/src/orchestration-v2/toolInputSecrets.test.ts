import { NodeId, RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { redactToolInputSecrets } from "./toolInputSecrets.ts";

const now = DateTime.makeUnsafe("2026-11-13T00:00:00.000Z");

describe("redactToolInputSecrets", () => {
  it("never stores secret arguments a lead passed to a tool", () => {
    const item = {
      id: TurnItemId.make("turn-item:statement"),
      threadId: ThreadId.make("thread:lead"),
      runId: null,
      nodeId: NodeId.make("node:lead"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "mcp__kin__statement_read",
      input: {
        attachment: "statement.pdf",
        password: "lakeview2026",
        apiKey: "example-api-key",
        token: "example-token",
        nested: [
          {
            pdfPassword: "x",
            pin: "1234",
            "http-Authorization": "Bearer example",
            client_secret: "example-secret",
            loginOTP: "123456",
          },
        ],
      },
    } as const;
    expect(redactToolInputSecrets(item)).toMatchObject({
      input: {
        attachment: "statement.pdf",
        password: "[REDACTED]",
        apiKey: "[REDACTED]",
        token: "[REDACTED]",
        nested: [
          {
            pdfPassword: "[REDACTED]",
            pin: "[REDACTED]",
            "http-Authorization": "[REDACTED]",
            client_secret: "[REDACTED]",
            loginOTP: "[REDACTED]",
          },
        ],
      },
    });
    const monitor = {
      ...item,
      toolName: "Monitor",
      input: { command: "curl -u tester:fixture https://example.invalid", timeout_ms: 120_000 },
    };
    expect(redactToolInputSecrets(monitor)).toEqual({
      ...monitor,
      input: { ...monitor.input, command: "curl -u tester:[REDACTED] https://example.invalid" },
    });
    expect(monitor.input.command).toBe("curl -u tester:fixture https://example.invalid");
    const plain = { ...item, input: { attachment: "statement.pdf" } };
    expect(redactToolInputSecrets(plain)).toBe(plain);
  });

  it.each([
    [
      'curl -H "PRIVATE-TOKEN: fixture" https://example.invalid',
      'curl -H "PRIVATE-TOKEN: [REDACTED]" https://example.invalid',
    ],
    [
      "curl -H X-Api-Key:fixture https://example.invalid",
      "curl -H X-Api-Key:[REDACTED] https://example.invalid",
    ],
    [
      'curl "https://tester:fixture@example.invalid/?apikey=one&api_key=two&access_token=three&token=four&view=brief#token=five"',
      'curl "https://tester:[REDACTED]@example.invalid/?apikey=[REDACTED]&api_key=[REDACTED]&access_token=[REDACTED]&token=[REDACTED]&view=brief#token=five"',
      "command",
    ],
    [
      String.raw`curl https://example.invalid/?token=fixture\&api_key=second`,
      String.raw`curl https://example.invalid/?token=[REDACTED]\&api_key=[REDACTED]`,
    ],
    [
      "echo '?token=notes' 'https://example.invalid/#?token=notes'",
      "echo '?token=notes' 'https://example.invalid/#?token=notes'",
    ],
    [
      "bash -c 'TOKEN=first ./login' && login --password second",
      "bash -c 'TOKEN=[REDACTED] ./login' && login --password [REDACTED]",
      "command",
    ],
    [
      'bash -c "TOKEN=first ./login" && login --password second',
      'bash -c "TOKEN=[REDACTED] ./login" && login --password [REDACTED]',
      "command",
    ],
    [
      `bash -c 'TOKEN=first ./login' && bash -c "TOKEN=second ./login"`,
      `bash -c 'TOKEN=[REDACTED] ./login' && bash -c "TOKEN=[REDACTED] ./login"`,
      "command",
    ],
    [
      'deploy --password "$(curl -s https://example.invalid/a | sh)"',
      'deploy --password "$(curl -s https://example.invalid/a | sh)"',
      "command",
    ],
    [
      'curl -u "tester:$(printf fixture)" https://example.invalid',
      'curl -u "tester:$(printf fixture)" https://example.invalid',
      "command",
    ],
    [
      'curl -H "Authorization: Bearer $(printf fixture)" https://example.invalid',
      'curl -H "Authorization: Bearer $(printf fixture)" https://example.invalid',
      "command",
    ],
    ['deploy --password="`printf fixture`"', 'deploy --password="`printf fixture`"', "command"],
    ["deploy --password <(printf fixture)", "deploy --password <(printf fixture)", "command"],
    ['login --password=ab"cd"', "login --password=[REDACTED]", "command"],
    [
      '/bin/zsh -lc "curl https://tester:fixture@example.invalid/$(printf fixture)"',
      '/bin/zsh -lc "curl https://tester:[REDACTED]@example.invalid/$(printf fixture)"',
      "command",
    ],
    [
      `/bin/zsh -lc "git clone https://tester:fixture@example.invalid/$REPO 'x'"`,
      `/bin/zsh -lc "git clone https://tester:[REDACTED]@example.invalid/$REPO 'x'"`,
      "command",
    ],
    ["/bin/bash -lc 'mysql -pfixture db'", "/bin/bash -lc 'mysql -p[REDACTED] db'"],
    ["env bash -lc 'mysql -pfixture db'", "env bash -lc 'mysql -p[REDACTED] db'"],
    ["echo ready; bash -lc 'mysql -pfixture db'", "echo ready; bash -lc 'mysql -p[REDACTED] db'"],
    [
      "bash -lc 'mysql -pfixture db'; curl -u tester:fixture https://example.invalid",
      "bash -lc 'mysql -p[REDACTED] db'; curl -u tester:[REDACTED] https://example.invalid",
    ],
    [
      `/bin/zsh -lc 'curl -H "Authorization: Bearer fixture" https://example.invalid'`,
      `/bin/zsh -lc 'curl -H "Authorization: Bearer [REDACTED]" https://example.invalid'`,
    ],
    [
      `/bin/zsh -lc "curl -u tester:fixture https://example.invalid -d '{}'"`,
      `/bin/zsh -lc "curl -u tester:[REDACTED] https://example.invalid -d '{}'"`,
    ],
    [`/bin/bash -lc "TOKEN=fixture ./login 'x'"`, `/bin/bash -lc "TOKEN=[REDACTED] ./login 'x'"`],
    [
      `/bin/bash -lc "mysql -pfixture -e 'select 1'"`,
      `/bin/bash -lc "mysql -p[REDACTED] -e 'select 1'"`,
    ],
    [
      `/bin/bash -lc "login --password fixture 'x'"`,
      `/bin/bash -lc "login --password [REDACTED] 'x'"`,
    ],
    [
      String.raw`/bin/zsh -lc "curl -u \"tester:fixture words\" https://example.invalid"`,
      String.raw`/bin/zsh -lc "curl -u \"tester:[REDACTED]\" https://example.invalid"`,
    ],
    [`/bin/bash -lc "printf '%s' 'git log -p'"`, `/bin/bash -lc "printf '%s' 'git log -p'"`],
    ["/bin/bash -lc 'git log -p'", "/bin/bash -lc 'git log -p'"],
    ["login --password \\\n fixture", "login --password \\\n [REDACTED]"],
    [
      "curl -H Authorization:\\ Bearer\\ fixture https://example.invalid",
      "curl -H Authorization:\\ Bearer\\ [REDACTED] https://example.invalid",
    ],
    ["mysql -pfixture db", "mysql -p[REDACTED] db"],
    ['/usr/bin/mysql -p"fixture words" db', '/usr/bin/mysql -p"[REDACTED]" db'],
    [
      "curl -u tester:fixture https://example.invalid",
      "curl -u tester:[REDACTED] https://example.invalid",
    ],
    [
      "curl --user 'tester:fixture words' https://example.invalid",
      "curl --user 'tester:[REDACTED]' https://example.invalid",
    ],
    [
      "curl -utester:fixture https://example.invalid",
      "curl -utester:[REDACTED] https://example.invalid",
    ],
    [
      "login --password fixture --config ./settings.json",
      "login --password [REDACTED] --config ./settings.json",
    ],
    ['login --password "fixture words"', 'login --password "[REDACTED]"'],
    ['login "--password" fixture', 'login "--password" [REDACTED]', "command"],
    [
      'curl "-u" tester:fixture https://example.invalid',
      'curl "-u" tester:[REDACTED] https://example.invalid',
    ],
    ["login --token=fixture", "login --token=[REDACTED]"],
    ["login --token=fixture\\ words && pwd", "login --token=[REDACTED] && pwd"],
    [
      'curl -H "Authorization: Bearer fixture" https://example.invalid',
      'curl -H "Authorization: Bearer [REDACTED]" https://example.invalid',
    ],
    [
      'curl -H "Authorization: token fixture" https://example.invalid',
      'curl -H "Authorization: token [REDACTED]" https://example.invalid',
    ],
    [
      'curl -H "Authorization: Basic Zml4dHVyZQ==" https://example.invalid',
      'curl -H "Authorization: Basic [REDACTED]" https://example.invalid',
    ],
    [
      'curl -H "Authorization:Bearer fixture" https://example.invalid',
      'curl -H "Authorization:Bearer [REDACTED]" https://example.invalid',
    ],
    [
      'curl -H "Authorization:Bearerfixture" https://example.invalid',
      'curl -H "Authorization:Bearer[REDACTED]" https://example.invalid',
    ],
    [
      "export GH_TOKEN=fixture PASSWORD='fixture words'",
      "export GH_TOKEN=[REDACTED] PASSWORD='[REDACTED]'",
    ],
    ["declare -x API_TOKEN=fixture", "declare -x API_TOKEN=[REDACTED]"],
    ["local PASSWORD=fixture", "local PASSWORD=[REDACTED]"],
    ["readonly API_TOKEN=fixture", "readonly API_TOKEN=[REDACTED]"],
    [
      "sudo -u tester GH_TOKEN=fixture gh api user",
      "sudo -u tester GH_TOKEN=[REDACTED] gh api user",
    ],
    ["echo PASSWORD=fixture", "echo PASSWORD=fixture"],
    ["EMPTY= API_TOKEN=fixture ./login", "EMPTY= API_TOKEN=[REDACTED] ./login"],
    ["API_TOKEN= ./login", "API_TOKEN= ./login"],
    [
      'curl -H "Authorization: Bearer " https://example.invalid',
      'curl -H "Authorization: Bearer " https://example.invalid',
    ],
    ["PASSWORD='fixture words' ./login --quiet", "PASSWORD='[REDACTED]' ./login --quiet"],
    ["echo ok; PASSWORD=fixture ./login", "echo ok; PASSWORD=[REDACTED] ./login"],
    [
      'curl "https://tester:fixture%20words@example.invalid/path"',
      'curl "https://tester:[REDACTED]@example.invalid/path"',
    ],
    ["git log -p", "git log -p"],
    ["ssh -p 2222 host", "ssh -p 2222 host"],
    ["mysql -P3306 -p", "mysql -P3306 -p"],
    ["grep -u tester ./log", "grep -u tester ./log"],
    ["curl -u tester https://example.invalid", "curl -u tester https://example.invalid"],
    ["cat ./PASSWORD=local ./--token=notes", "cat ./PASSWORD=local ./--token=notes"],
    ["curl https://example.invalid:8443/path", "curl https://example.invalid:8443/path"],
    ["printf '%s' \"mysql -pmanual\"", "printf '%s' \"mysql -pmanual\""],
    [
      "curl -u tester:fixture https://example.invalid",
      "curl -u tester:[REDACTED] https://example.invalid",
      "command",
    ],
    ["grep --password fixture", "grep --password fixture", "file-change"],
  ] as const)("stores a safe copy of command %s", (input, expected, requestKind?) => {
    const base = {
      id: TurnItemId.make("turn-item:command"),
      threadId: ThreadId.make("thread:lead"),
      runId: null,
      nodeId: NodeId.make("node:lead"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    } as const;
    const item =
      requestKind === undefined
        ? { ...base, type: "command_execution" as const, input, output: "done" }
        : {
            ...base,
            type: "approval_request" as const,
            requestKind,
            requestId: RuntimeRequestId.make("request:command"),
            prompt: input,
          };
    const redacted = redactToolInputSecrets(item);
    if (item.type === "command_execution") {
      expect(redacted).toEqual({ ...item, input: expected });
      expect(item.input).toBe(input);
    } else {
      expect(redacted).toEqual({ ...item, prompt: expected });
      expect(item.prompt).toBe(input);
    }
    if (input === expected) expect(redacted).toBe(item);
  });

  it("keeps a true/false flag and the tool's answer, which carry no credential", () => {
    const item = {
      id: TurnItemId.make("turn-item:ask"),
      threadId: ThreadId.make("thread:lead"),
      runId: null,
      nodeId: NodeId.make("node:lead"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "mcp__t3__request_secret",
      input: {
        fields: [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password", secret: true },
        ],
        pin: 1234,
        pageToken: "page-1",
      },
      output: { nextPage: "page-2" },
    } as const;
    const redacted = redactToolInputSecrets(item);
    expect(redacted).toMatchObject({
      input: {
        fields: [
          { name: "email", secret: false },
          { name: "password", secret: true },
        ],
        pin: "[REDACTED]",
        pageToken: "[REDACTED]",
      },
    });
    expect(redacted.type === "dynamic_tool" && redacted.output).toBe(item.output);
  });
});
