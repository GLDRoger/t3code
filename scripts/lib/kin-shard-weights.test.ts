import { expect, it } from "vite-plus/test";

import { executedFileSeconds } from "./kin-shard-timings.ts";

it("pairs concurrent file results with their durations without counting replays or audits", () => {
  const log = [
    "2026-12-04T16:02:11.8225646Z ~/apps/server$ vp test run 'src/a.test.ts' ○ cache miss",
    "~/apps/server$ vp test run 'src/b.spec.tsx' ⊘ cache disabled",
    " \u001b[32m✓\u001b[0m src/a.test.ts (10 tests) 9ms",
    " ✓ src/b.spec.tsx (1 test) 20ms",
    "   Duration  1.16s (tests 1%)",
    "   Duration  873ms (tests 3%)",
    "~/apps/server$ vp test run 'src/c.test.ts' ◉ remote cache hit, replaying",
    " ✓ src/c.test.ts (1 test) 2ms",
    "   Duration  400ms (tests 1%)",
    "Verifying cached result without cache: sample-task",
    "~/apps/server$ vp test run 'src/c.test.ts' ⊘ cache disabled",
    " ✓ src/c.test.ts (1 test) 2ms",
    "   Duration  500ms (tests 1%)",
    "Cached tests: 1 files, 1 per task, concurrency 2",
    "~/apps/server$ vp test run 'src/d.test.ts' ○ cache miss",
    " ✓ src/d.test.ts (1 test) 2ms",
    "   Duration  603ms (tests 1%)",
  ].join("\n");
  expect([...executedFileSeconds(log)]).toEqual([
    ["src/a.test.ts", 1.16],
    ["src/b.spec.tsx", 0.873],
    ["src/d.test.ts", 0.603],
  ]);
});

it("does not carry unfinished duration pairings into a new cache run", () => {
  const log = [
    "Cached tests: 2 files, 1 per task, concurrency 2",
    "~/apps/server$ vp test run 'src/a.test.ts' ○ cache miss",
    "~/apps/server$ vp test run 'src/b.test.ts' ○ cache miss",
    " ✓ src/a.test.ts (1 test) 10ms",
    "2026-12-04T16:03:11.8225646Z Cached tests: 2 files, 1 per task, concurrency 2",
    "~/apps/server$ vp test run 'src/b.test.ts' ◉ remote cache hit, replaying",
    " ✓ src/b.test.ts (1 test) 2ms",
    "   Duration  500ms (tests 1%)",
    "~/apps/server$ vp test run 'src/c.test.ts' ○ cache miss",
    " ✓ src/c.test.ts (1 test) 20ms",
    "   Duration  2.25s (tests 1%)",
  ].join("\n");
  expect([...executedFileSeconds(log)]).toEqual([["src/c.test.ts", 2.25]]);
});
