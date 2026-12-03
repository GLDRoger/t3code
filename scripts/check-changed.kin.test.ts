// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { MODEL_COVERS, modelsFor, modelsToReconfirm } from "./kin-model.ts";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { kinChangedChecks, kinTests } from "./check-changed.kin.ts";

it.each([
  ["apps/server/src/kin/persistence/migrations/K203_Watches.ts", ["leaver", "budgets", "wire"]],
  ["apps/server/src/kin/persistence/KinMigrations.ts", ["leaver", "budgets", "wire"]],
  ["apps/server/src/kin/work/mcp/docTools.ts", ["budgets", "wire"]],
  ["apps/server/src/kin/work/leadWork.ts", ["budgets", "wire"]],
  ["apps/server/src/kin/mcp/agentContextBudget.json", ["budgets", "wire"]],
  ["apps/server/src/mcp/toolkits/thread/tools.ts", ["budgets"]],
  ["packages/contracts/src/kinChat.ts", ["budgets", "wire"]],
  ["packages/shared/src/kinVisual.ts", ["budgets"]],
  ["apps/web/src/components/sidebar/SidebarThreadRow.tsx", []],
  ["apps/mobile/src/features/chats/widgets/KinVisual.tsx", ["phone", "coverage"]],
  ["packages/client-runtime/src/mcpApps/host.ts", ["phone"]],
  ["apps/server/src/kin/people/leaver.test.ts", ["wire"]],
] as const)("runs cross-file checks for %s", (file, checks) => {
  const tests = {
    coverage: [
      "apps/server/src/kin/work/counted.test.ts",
      "apps/server/src/kin/featureMap/featureMap.test.ts",
    ],
    wire: [
      "apps/server/src/kin/wireBudget.test.ts",
      "apps/server/src/kin/work/counted.test.ts",
      "apps/server/src/kin/featureMap/featureMap.test.ts",
      "evals/mcp-tool-use/kin-checks.test.ts",
    ],
    leaver: ["apps/server/src/kin/people/leaver.test.ts"],
    phone: [
      "apps/mobile/src/features/chats/contract/mcpAppWebView.kin-contract.test.ts",
      "apps/mobile/src/features/chats/widgets/kinVisualMessage.test.ts",
    ],
    budgets: [
      "apps/server/src/kin/lead/deferredTools.test.ts",
      "apps/server/src/kin/mcp/layer.test.ts",
    ],
  };
  if (checks.some((check) => check === "phone"))
    assert.include(decide([file], readWorkspace(), false).affected, "@t3tools/mobile");
  assert.deepStrictEqual(
    kinTests([file], /\.(?:[cm]?[jt]sx?|astro)$/, /\.test\.[cm]?[jt]sx?$/),
    checks.flatMap((check) => tests[check]),
  );
});

it("checks a Kin model only when its folder or its runner changed", () => {
  assert.deepStrictEqual(modelsFor(["verification/kin/checkin/CheckIn.tla"]), ["checkin"]);
  assert.deepStrictEqual(modelsFor(["verification/kin/money/view.ts"]), ["money"]);
  assert.deepStrictEqual(modelsFor(["scripts/kin-model.ts"]), Object.keys(MODEL_COVERS));
  assert.deepStrictEqual(modelsFor(["apps/server/src/kin/work/money.ts", "docs/kin/RULES.md"]), []);
});

it("runs no model on a change to covered code, and still asks to re-confirm it", () => {
  const cardAnswers = "apps/server/src/kin/work/cardAnswers.ts";
  assert.deepStrictEqual(modelsFor([cardAnswers]), []);
  assert.deepStrictEqual(modelsToReconfirm([cardAnswers]), ["send", "money", "questions"]);
});

it("asks to re-confirm a model whose covered code changed without it", () => {
  const queue = "apps/server/src/kin/lead/KinEventQueue.ts";
  assert.deepStrictEqual(modelsToReconfirm([queue]), ["reply", "checkin"]);
  assert.deepStrictEqual(modelsToReconfirm([queue, "verification/kin/reply/Reply.tla"]), [
    "checkin",
  ]);
  assert.deepStrictEqual(modelsToReconfirm(["scripts/kin-model.ts"]), []);
});

it.effect("keeps branch and model steps ordered when a model is skipped", () =>
  Effect.gen(function* () {
    const root = NodePath.resolve(import.meta.dirname, "..");
    const checks = yield* kinChangedChecks(
      root,
      "HEAD",
      [
        "verification/kin/checkin/CheckIn.tla",
        "verification/kin/money/view.ts",
        "apps/server/src/kin/lead/KinEventQueue.ts",
      ],
      (name, args) => ({ name, run: Effect.succeed({ ok: true, output: args.join(" ") }) }),
    );

    assert.deepStrictEqual(
      checks.steps.map(({ name }) => name),
      ["kin branch", "kin model money"],
    );
    assert.deepStrictEqual(yield* checks.steps[1]!.run, {
      ok: true,
      output: "exec node scripts/kin-model.ts money --if-java",
    });
    assert.isFalse(checks.cacheable);
    assert.include(checks.notes[0], "checkin: NOT RUN");
    assert.include(checks.notes[1], "reply: covered code changed");
  }).pipe(
    Effect.provide([
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { CHECK_CHANGED_SKIP_MODELS: "checkin" } }),
      ),
      NodeServices.layer,
    ]),
  ),
);

it("covers, for each Kin model, exactly the files its README's Covers names, and each exists", () => {
  const root = NodePath.resolve(import.meta.dirname, "..");
  for (const [name, covers] of Object.entries(MODEL_COVERS)) {
    const readme = NodeFS.readFileSync(
      NodePath.join(root, "verification/kin", name, "README.md"),
      "utf8",
    );
    const block = readme.slice(readme.indexOf("**Covers**")).split(/\n\n(?!- )/)[0]!;
    const named = [...block.matchAll(/`((?:apps|packages)\/[^`]+)`/g)].flatMap(([, path]) => {
      const braces = /^(.*)\{([^}]*)\}(.*)$/.exec(path!);
      return braces === null
        ? [path!]
        : braces[2]!.split(",").map((one) => `${braces[1]}${one}${braces[3]}`);
    });
    assert.deepStrictEqual([...covers].toSorted(), [...new Set(named)].toSorted(), name);
    for (const file of covers) assert.isTrue(NodeFS.existsSync(NodePath.join(root, file)), file);
  }
});
