import * as NodeURL from "node:url";
import { KinOrgId, KinMemoryItemId, type VcsError } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type { PlatformError } from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";

import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import * as Vcs from "../../vcs/VcsProcess.ts";
import { runKinMigrations } from "../persistence/KinMigrations.ts";
import { sha256Hex } from "../shortHash.ts";
import * as Memory from "./Memory.ts";
import * as MemoryConfig from "./MemoryConfig.ts";
import { FIXTURE_QUOTE, fixtureItem } from "./__fixtures__/items.ts";
import { runShadowRescue, formatShadowPlan } from "./shadowRescue.ts";

const early = "2026-11-01T00:00:00Z";
const cutoff = "2026-11-10T12:42:41Z";
const shadow = "kin/shadow/fixture-lead";
const org = "fixture-org";
const secret = ["gh", "p_"].join("") + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6";

type RescuePlan = (
  input: Omit<Parameters<typeof runShadowRescue>[0], "directMainPush">,
) => ReturnType<typeof runShadowRescue>;

const fixture = <A, E, R>(
  use: (input: {
    stateDir: string;
    git: (
      args: ReadonlyArray<string>,
      cwd?: string,
      date?: string,
    ) => Effect.Effect<string, VcsError>;
    put: (path: string, text: string) => Effect.Effect<void, PlatformError>;
    remote: string;
    dbPath: string;
    plan: RescuePlan;
    cli: (
      args: ReadonlyArray<string>,
      direct?: boolean,
    ) => Effect.Effect<Vcs.VcsProcessOutput, VcsError>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const vcs = yield* Vcs.VcsProcess;
    const stateDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const writer = `${stateDir}/kin/${org}/memory`;
    const remote = `${stateDir}/remote.git`;
    const dbPath = `${stateDir}/statev2.sqlite`;
    const git = (args: ReadonlyArray<string>, cwd = writer, date = early) =>
      vcs
        .run({
          operation: "test.shadowRescue",
          command: "git",
          cwd,
          args: cwd === remote ? [`--git-dir=${remote}`, ...args] : args,
          env: {
            GIT_AUTHOR_NAME: "Fixture Bot",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_NAME: "Fixture Bot",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_DATE: date,
            GIT_AUTHOR_DATE: date,
          },
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const put = (path: string, text: string) => fs.writeFileString(`${writer}/${path}`, text);
    yield* fs.makeDirectory(`${writer}/people`, { recursive: true });
    yield* fs.makeDirectory(`${writer}/claims`, { recursive: true });
    yield* git(["init", "-b", "main"]);
    yield* put("rules.md", "Fixture rules only\n");
    yield* put("people/existing.md", note("existing"));
    yield* put("people/gone.md", note("gone"));
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "base"]);
    yield* git(["switch", "-c", shadow]);
    yield* put("people/keep.md", note("keep", { source: "wakeup:fixture-wake" }));
    yield* put("people/event.md", note("event", { source: "kin:event:fixture-event" }));
    yield* put("people/late-event.md", note("late-event", { source: "kin:event:late-event" }));
    yield* put("people/group.md", note("group", { chat: "group-chat" }));
    yield* put(
      "people/cleared.md",
      note("cleared", { source: "kin:chat:owner-chat:message:cleared", quote: FIXTURE_QUOTE }),
    );
    yield* put("people/quoted.md", note("quoted", { quote: FIXTURE_QUOTE }));
    yield* put("people/gone.md", note("gone", { title: "shadow changes this" }));
    yield* put("people/existing.md", note("existing", { title: "shadow changes this" }));
    yield* put("people/copy.md", note("existing"));
    yield* put("people/legacy-copy.md", note("legacy"));
    yield* put("people/backup.md", note("backup"));
    yield* put("people/unproved.md", note("unproved", { source: "wakeup:not-here" }));
    yield* put(
      "people/late-source.md",
      note("late-source", { source: "kin:chat:owner-chat:message:late" }),
    );
    yield* put("people/member.md", note("member", { trust: "member" }));
    yield* put(
      "people/shared.md",
      note("shared", {
        shared_from: { person: "other", chat: "other-chat", name: "Other", chat_name: "Other" },
      }),
    );
    yield* put("claims/wrong.md", note("wrong"));
    yield* put("people/key.md", note("key").replace("Invented fixture body.", secret));
    yield* put(`people/${secret}.md`, "Invalid fixture, secret path\n");
    yield* put("rules.md", "Unapproved replacement rules\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "shadow before"]);
    yield* put("people/late.md", note("late"));
    yield* put("people/keep.md", note("keep", { title: "Post-cutover revision" }));
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "shadow at boundary"], writer, cutoff);
    const shadowTip = yield* git(["rev-parse", "HEAD"]);
    yield* git(["switch", "main"]);
    yield* put("people/existing.md", note("existing", { title: "default changes this" }));
    yield* git(["rm", "people/gone.md"]);
    yield* put("people/legacy.md", note("legacy", { quote: [1, 2] }));
    yield* put("people/backup.md.bak", note("backup"));
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "default changes"]);
    const head = yield* git(["rev-parse", "HEAD"]);
    yield* git(["clone", "--bare", "--no-local", writer, remote], stateDir);
    yield* Effect.gen(function* () {
      yield* runKinMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_orgs VALUES (${org}, 'Fixture', ${early})`;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
        VALUES ('owner', ${org}, 'owner', 'Fixture Owner', ${early})`;
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
        VALUES ('fixture-lead', ${org}, 'Fixture Lead', 'lead', 'owner', ${early})`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
        VALUES ('owner-chat', ${org}, 'direct', 'owner-lead', 0, ${early}),
          ('group-chat', ${org}, 'team_group', NULL, 0, ${early})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
        VALUES ('owner-member', ${org}, 'owner-chat', 'person', 'owner', 'owner', ${early})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('lead-member', ${org}, 'owner-chat', 'agent', 'fixture-lead', 'member', ${early})`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES ('fixture-lead', ${org}, 'Fixture Lead', 'L2', 0, '{}', '[]', 'owner-chat')`;
      yield* sql`UPDATE kin_sql_migrations SET created_at = '2026-11-10 12:42:41' WHERE migration_id = 35`;
      yield* sql`INSERT INTO kin_memory_heads (org_id, branch, head)
        VALUES (${org}, 'main', ${head}), (${org}, ${shadow}, ${shadowTip})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status, event_ids)
        VALUES ('fixture-wake', ${org}, 'fixture-lead', 'fixture', ${Date.parse(early)}, 'completed', '[]')`;
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at)
        VALUES ('fixture-event', ${org}, 'fixture-lead', 'fixture', 'P0', '{}', ${Date.parse(early)}, ${Date.parse(early)}),
          ('late-event', ${org}, 'fixture-lead', 'fixture', 'P0', '{}', ${Date.parse(early)}, ${Date.parse(cutoff)})`;
      for (const [id, at, seq] of [
        ["early", "2026-10-30 00:00:00", 1],
        ["late", "2026-11-10T12:42:41.500Z", 2],
      ] as const)
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
          author_member_id, author_role, kind, body, mentions_json, status, created_at)
          VALUES (${id}, ${org}, 'owner-chat', ${seq}, 'human', 'owner', 'owner-member', 'owner',
            'text', 'Invented message text.', '[]', 'posted', ${at})`;
    }).pipe(Effect.provide(NodeSqlite.layer({ filename: dbPath })));
    const plan: RescuePlan = (input) =>
      runShadowRescue({ ...input, directMainPush: true }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            KIN_MEMORY_REPOSITORIES: JSON.stringify([{ orgId: org, repoUrl: remote }]),
          }),
        ),
      );
    const cli = (args: ReadonlyArray<string>, direct = true) =>
      vcs.run({
        operation: "test.shadowRescueCli",
        command: process.execPath,
        args: [
          NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url)),
          "kin",
          "shadow-rescue",
          "--state-dir",
          stateDir,
          ...args,
        ],
        cwd: process.cwd(),
        env: {
          KIN_MEMORY_DIRECT_PUSH: String(direct),
          KIN_MEMORY_REPOSITORIES: JSON.stringify([{ orgId: org, repoUrl: remote }]),
        },
        allowNonZeroExit: true,
      });
    yield* use({ stateDir, git, put, remote, dbPath, plan, cli });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Vcs.layer.pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    ),
  );

const note = (id: string, fields: Record<string, unknown> = {}) =>
  fixtureItem({
    id,
    kind: "person",
    title: `Invented title: ${id}`,
    due: null,
    on_due: undefined,
    review_by: null,
    links: [`person:${id}`],
    source: "kin:chat:owner-chat:message:early",
    ...fields,
  });

it.live(
  "plans only reviewed legacy notes and lands the exact set once without touching shadow or SQLite",
  () =>
    fixture(({ stateDir, git, remote, dbPath, plan, cli }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const mainBefore = yield* git(["rev-parse", "main"], remote);
        const shadowBefore = yield* git(["rev-parse", shadow], remote);
        const dbBefore = yield* fs.readFile(dbPath);
        const preview = yield* plan({ stateDir, agent: shadow });
        const text = formatShadowPlan(preview);
        const plain = yield* cli(["--agent", shadow]);
        assert.strictEqual(plain.exitCode, 0, plain.stderr);
        assert.strictEqual(plain.stdout.trim(), `Memory write mode: direct\n${text}`);
        for (const value of [
          "Invented fixture body.",
          "Invented title",
          "Post-cutover revision",
          FIXTURE_QUOTE,
          secret,
          "Unapproved replacement rules",
        ])
          assert.notInclude(text + JSON.stringify(preview), value);
        assert.deepStrictEqual(
          preview.entries.filter(({ decision }) => decision === "land").map(({ path }) => path),
          ["people/backup.md", "people/event.md", "people/keep.md", "people/quoted.md"],
        );
        for (const [path, reason] of [
          ["people/gone.md", "default-removed"],
          ["people/existing.md", "default-changed"],
          ["people/copy.md", "id-clash"],
          ["people/legacy-copy.md", "id-clash"],
          ["people/unproved.md", "origin-unproved"],
          ["people/member.md", "origin-unproved"],
          ["people/group.md", "origin-unproved"],
          ["people/late-event.md", "origin-unproved"],
          ["people/cleared.md", "origin-unproved"],
          ["people/shared.md", "origin-unproved"],
          ["people/late-source.md", "origin-unproved"],
          ["people/late.md", "after-cut-over"],
          ["claims/wrong.md", "unreadable"],
          ["people/key.md", "secret"],
          [null, "secret"],
          ["rules.md", "path-not-allowed"],
        ])
          assert.isTrue(
            preview.entries.some((row) => row.path === path && row.reason === reason),
            String(path),
          );
        assert.strictEqual(yield* git(["rev-parse", "main"], remote), mainBefore);
        const result = yield* plan({ stateDir, fingerprint: preview.fingerprint });
        assert.strictEqual(yield* git(["rev-parse", "main^"], remote), mainBefore);
        assert.strictEqual(
          yield* git(["diff-tree", "--no-commit-id", "--name-only", "-r", "main"], remote),
          "INDEX.md\npeople/backup.md\npeople/event.md\npeople/keep.md\npeople/quoted.md",
        );
        assert.notInclude(yield* git(["show", "main:people/quoted.md"], remote), FIXTURE_QUOTE);
        assert.notInclude(
          yield* git(["show", "main:people/keep.md"], remote),
          "Post-cutover revision",
        );
        assert.strictEqual(yield* git(["rev-parse", shadow], remote), shadowBefore);
        assert.strictEqual(yield* git(["rev-parse", shadow]), shadowBefore);
        assert.strictEqual(yield* git(["rev-parse", "main"]), mainBefore);
        assert.deepStrictEqual(yield* fs.readFile(dbPath), dbBefore);
        const again = yield* plan({ stateDir });
        assert.strictEqual(again.land, 0);
        assert.strictEqual(
          (yield* plan({ stateDir, fingerprint: again.fingerprint })).commit,
          undefined,
        );
        assert.strictEqual(yield* git(["rev-parse", "main"], remote), result.commit);
      }),
    ),
);

it.live(
  "refuses a stale fingerprint after the remote default branch changed the planned file",
  () =>
    fixture(({ stateDir, git, put, remote, plan }) =>
      Effect.gen(function* () {
        const preview = yield* plan({ stateDir });
        yield* git(["commit", "--allow-empty", "-m", "unrelated default commit"]);
        yield* git(["push", remote, "main"]);
        const empty = yield* plan({ stateDir });
        assert.deepStrictEqual(empty.entries, preview.entries);
        assert.notStrictEqual(empty.fingerprint, preview.fingerprint);
        yield* put("people/keep.md", note("keep", { title: "Default owner edited this" }));
        yield* git(["add", "people/keep.md"]);
        yield* git(["commit", "-m", "default owner changes planned file"]);
        yield* git(["push", remote, "main"]);
        const moved = yield* git(["rev-parse", "main"], remote);
        const refused = yield* Effect.flip(plan({ stateDir, fingerprint: empty.fingerprint }));
        assert.propertyVal(refused, "reason", "Plan fingerprint changed; run plan again.");
        assert.strictEqual(yield* git(["rev-parse", "main"], remote), moved);
      }),
    ),
);

it.live("plans while the server owns the state directory but refuses land in both modes", () =>
  fixture(({ stateDir, git, remote, plan, cli }) =>
    Effect.gen(function* () {
      yield* holdServerOwnershipLock(`${stateDir}/server-runtime.json`);
      const before = yield* git(["rev-parse", "main"], remote);
      const preview = yield* plan({ stateDir });
      const previewFromCli = yield* cli(["--json"]);
      assert.strictEqual(previewFromCli.exitCode, 0, previewFromCli.stderr);
      assert.deepStrictEqual(
        JSON.parse(previewFromCli.stdout),
        JSON.parse(JSON.stringify({ publishMode: "direct", ...preview })),
      );
      for (const direct of [true, false]) {
        const refused = yield* cli(
          ["land", "--plan-fingerprint", preview.fingerprint, "--json"],
          direct,
        );
        assert.strictEqual(refused.exitCode, 2);
        assert.deepStrictEqual(JSON.parse(refused.stderr), {
          publishMode: direct ? "direct" : "pull-request",
          error: "Stop the server before landing; this state directory is owned.",
          refused: true,
        });
      }
      assert.strictEqual(yield* git(["rev-parse", "main"], remote), before);
    }).pipe(Effect.scoped),
  ),
);

it.live("publishes one review branch and adopts the notes only after a person merges it", () =>
  fixture(({ stateDir, cli, git, remote, dbPath }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const heads = ["for-each-ref", "--format=%(refname) %(objectname)", "refs"] as const;
      const remoteBefore = yield* git(heads, remote);
      const localBefore = yield* git(heads);
      const main = yield* git(["rev-parse", "main"], remote);
      const checksum = fs.readFile(dbPath).pipe(Effect.map(sha256Hex));
      const dbBefore = yield* checksum;
      const preview = yield* cli(["plan", "--json"], false);
      assert.strictEqual(preview.exitCode, 0, preview.stderr);
      const { fingerprint, publishMode } = JSON.parse(preview.stdout);
      assert.strictEqual(publishMode, "pull-request");
      const land = (approved: string, json = false) =>
        cli(["land", "--plan-fingerprint", approved, ...(json ? ["--json"] : [])], false);
      const stale = yield* land("0".repeat(20));
      assert.strictEqual(stale.exitCode, 2, stale.stderr);
      assert.include(stale.stderr, "Plan fingerprint changed");
      assert.strictEqual(yield* git(heads, remote), remoteBefore);

      const published = yield* land(fingerprint);
      assert.strictEqual(published.exitCode, 0, published.stderr);
      const branch = `kin/rescue/fixture-lead-${fingerprint}`;
      assert.include(published.stdout, "Memory write mode: pull-request");
      assert.include(published.stdout, branch);
      assert.include(published.stdout, "Open a pull request");
      assert.include(published.stdout, "delete");
      const commit = yield* git(["rev-parse", branch], remote);
      assert.include(published.stdout, commit);
      assert.strictEqual(
        yield* git(["rev-list", "--parents", `${main}..${branch}`], remote),
        `${commit} ${main}`,
      );
      const files = [
        "INDEX.md",
        "people/backup.md",
        "people/event.md",
        "people/keep.md",
        "people/quoted.md",
      ];
      assert.strictEqual(
        yield* git(["diff", "--name-only", main, branch], remote),
        files.join("\n"),
      );
      for (const path of files) assert.include(published.stdout, path);
      assert.notInclude(published.stdout, "people/key.md");
      assert.notInclude(published.stdout + published.stderr, "Invented fixture body.");
      assert.notInclude(published.stdout + published.stderr, "Invented title");
      assert.notInclude(published.stdout + published.stderr, FIXTURE_QUOTE);
      assert.deepStrictEqual(
        (yield* git(heads, remote)).split("\n"),
        [...remoteBefore.split("\n"), `refs/heads/${branch} ${commit}`].sort(),
      );

      const again = yield* land(fingerprint, true);
      assert.strictEqual(again.exitCode, 0, again.stderr);
      assert.include(again.stdout, commit);
      assert.propertyVal(JSON.parse(again.stdout).pullRequest, "alreadyPublished", true);
      assert.strictEqual(yield* git(["rev-parse", branch], remote), commit);
      assert.strictEqual(yield* git(heads), localBefore);
      const anchors = yield* SqlClient.SqlClient.use(
        (sql) => sql<{ branch: string; head: string }>`SELECT branch, head FROM kin_memory_heads
          WHERE org_id = ${org} ORDER BY branch`,
      ).pipe(Effect.provide(NodeSqlite.layer({ filename: dbPath, readonly: true })));
      assert.deepStrictEqual(anchors, [
        { branch: shadow, head: yield* git(["rev-parse", shadow], remote) },
        { branch: "main", head: main },
      ]);
      const reviewer = `${stateDir}/reviewer`;
      yield* git(["clone", "--no-local", remote, reviewer], stateDir);
      yield* git(["commit", "--allow-empty", "-m", "Default advances before review"], reviewer);
      yield* git(["push", "origin", "main"], reviewer);
      yield* git(["fetch", "--no-tags", remote, "main"]);
      const moved = yield* land(fingerprint);
      assert.strictEqual(moved.exitCode, 2, moved.stderr);
      assert.include(moved.stderr, "Plan fingerprint changed");
      const replanned = yield* cli(["plan", "--json"], false);
      assert.strictEqual(replanned.exitCode, 0, replanned.stderr);
      const approved = JSON.parse(replanned.stdout).fingerprint;
      assert.notStrictEqual(approved, fingerprint);
      const republished = yield* land(approved, true);
      assert.strictEqual(republished.exitCode, 0, republished.stderr);
      const { branch: nextBranch } = JSON.parse(republished.stdout).pullRequest;
      assert.notStrictEqual(nextBranch, branch);
      assert.strictEqual(
        yield* git(["rev-parse", `${nextBranch}^`], remote),
        yield* git(["rev-parse", "main"], remote),
      );
      assert.strictEqual(yield* git(["rev-parse", branch], remote), commit);
      assert.strictEqual(yield* git(heads), localBefore);
      assert.strictEqual(yield* checksum, dbBefore);

      // A separate checkout makes the merge, as a forge would.
      yield* git(["fetch", "origin", nextBranch], reviewer);
      yield* git(["merge", "--no-ff", "-m", "Owner merges rescue", "FETCH_HEAD"], reviewer);
      yield* git(["push", "origin", "main"], reviewer);
      const merged = yield* git(["rev-parse", "main"], remote);
      const orgId = KinOrgId.make(org);
      yield* Effect.gen(function* () {
        const memory = yield* Memory.Memory;
        yield* memory.syncCheckout(orgId);
        const wakeup = yield* memory.prepareWakeup(orgId, "fixture-wake");
        assert.strictEqual(wakeup.head, merged);
        const kept = yield* memory.readItemQuietly(orgId, KinMemoryItemId.make("keep"));
        assert.include(kept.body, "Invented fixture body.");
      }).pipe(
        Effect.provide(
          Memory.layer.pipe(
            Layer.provide(Layer.succeed(Memory.MemoryRecoveryHooks, { notify: () => Effect.void })),
            Layer.provide(MemoryConfig.layerForState(stateDir, [{ orgId, repoUrl: remote }])),
            Layer.provide(NodeSqlite.layer({ filename: dbPath })),
          ),
        ),
      );
      const after = yield* cli(["plan", "--json"], false);
      assert.strictEqual(after.exitCode, 0, after.stderr);
      assert.propertyVal(JSON.parse(after.stdout), "land", 0);
    }),
  ),
);

it.live("refuses to publish while a purge marker exists", () =>
  fixture(({ stateDir, cli, git, remote, plan }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const main = yield* git(["rev-parse", "main"], remote);
      const preview = yield* plan({ stateDir });
      yield* fs.writeFileString(`${stateDir}/kin/${org}/purge-in-flight`, "fixture marker");
      const refusal = yield* cli(["land", "--plan-fingerprint", preview.fingerprint], false);
      assert.strictEqual(refusal.exitCode, 2, refusal.stderr);
      assert.include(refusal.stderr, "A memory purge is in flight.");
      assert.strictEqual(yield* git(["rev-parse", "main"], remote), main);
    }),
  ),
);

it.live(
  "refuses a criss-cross history rather than picking a base that can restore a deletion",
  () =>
    fixture(({ stateDir, git, remote, dbPath, plan }) =>
      Effect.gen(function* () {
        const main = yield* git(["rev-parse", "main"]);
        const tip = yield* git(["rev-parse", shadow]);
        const legacy = yield* git(["rev-parse", `${tip}^`]);
        const left = yield* git([
          "commit-tree",
          `${main}^{tree}`,
          "-p",
          main,
          "-p",
          legacy,
          "-m",
          "main merge",
        ]);
        const right = yield* git([
          "commit-tree",
          `${legacy}^{tree}`,
          "-p",
          legacy,
          "-p",
          main,
          "-m",
          "shadow merge",
        ]);
        yield* git(["update-ref", `refs/heads/${shadow}`, right, tip]);
        yield* git(["push", remote, `${left}:refs/heads/main`]);
        yield* SqlClient.SqlClient.use(
          (sql) => sql`UPDATE kin_memory_heads SET head = ${right}
        WHERE org_id = ${org} AND branch = ${shadow}`,
        ).pipe(Effect.provide(NodeSqlite.layer({ filename: dbPath })));
        assert.lengthOf((yield* git(["merge-base", "--all", left, right])).split("\n"), 2);
        const refusal = yield* Effect.flip(plan({ stateDir }));
        assert.propertyVal(
          refusal,
          "reason",
          "The shadow and default branch have no single shared base.",
        );
      }),
    ),
);
