import type { KinOrgId, MemoryItemFrontMatter } from "@t3tools/contracts";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { acquireServerOwnership } from "../../serverOwnership.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as Vcs from "../../vcs/VcsProcess.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { shortHash } from "../shortHash.ts";
import { isItemPath } from "./checkoutPaths.ts";
import { parseFrontMatter } from "./frontMatter.ts";
import { memoryGit } from "./git.ts";
import * as MemoryModule from "./Memory.ts";
import * as Config from "./MemoryConfig.ts";
import * as Writer from "./MemoryWriter.ts";
import { readFiles, readTree } from "./objects.ts";
import { CHAT_SOURCE, withoutQuote } from "./quoteAccess.ts";
import * as Scan from "./secretScan.ts";

export class ShadowRescueRefused extends Schema.TaggedError<
  ShadowRescueRefused,
  { readonly brand: unique symbol }
>()("ShadowRescueRefused", { reason: Schema.String }) {}

const utcMs = (at: string) =>
  Date.parse(/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(at) ? at : `${at.replace(" ", "T")}Z`);

const provenOrigin = Effect.fn("ShadowRescue.provenOrigin")(function* (
  orgId: KinOrgId,
  cutOverMs: number,
  agentId: string,
  owner: string,
  item: MemoryItemFrontMatter,
) {
  if (item.trust === "member" || item.shared_from !== undefined) return false;
  const sql = yield* SqlClient.SqlClient;
  const toSql = Effect.mapError(toPersistenceSqlError("ShadowRescue.provenOrigin"));
  const wakeup = /^wakeup:(.+)$/.exec(item.source)?.[1];
  const event = /^kin:event:(.+)$/.exec(item.source)?.[1];
  const [, cited, message] = CHAT_SOURCE.exec(item.source) ?? [];
  if (wakeup === undefined && event === undefined && cited === undefined) return false;
  if (wakeup !== undefined) {
    const [ran] = yield* sql`SELECT 1 FROM kin_wakeups WHERE org_id = ${orgId}
      AND wakeup_id = ${wakeup} AND agent_id = ${agentId}
      AND started_at < ${cutOverMs}`.pipe(toSql);
    if (ran === undefined) return false;
  }
  if (event !== undefined) {
    const [queued] = yield* sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId}
      AND event_id = ${event} AND agent_id = ${agentId}
      AND queued_at < ${cutOverMs}`.pipe(toSql);
    if (queued === undefined) return false;
  }
  // The message's own time bounds the note, not its commit's; a cleared chat's are gone.
  if (message !== undefined) {
    const [said] = yield* sql<{ at: string }>`SELECT created_at AS "at" FROM kin_messages
      WHERE org_id = ${orgId} AND chat_id = ${cited} AND message_id = ${message}`.pipe(toSql);
    if (said === undefined || !(utcMs(said.at) < cutOverMs)) return false;
  }
  const chats = [...new Set([item.chat, cited].filter((chat) => chat !== undefined))];
  if (chats.length === 0) return true;
  const direct = yield* sql<{ chatId: string }>`SELECT c.chat_id AS "chatId"
    FROM kin_chats c WHERE c.org_id = ${orgId} AND c.kind = 'direct'
      AND c.chat_id IN ${sql.in(chats)}
      AND EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
        AND m.chat_id = c.chat_id AND m.agent_id = ${agentId})
      AND EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
        AND m.chat_id = c.chat_id AND m.person_id = ${owner})
      AND NOT EXISTS (SELECT 1 FROM kin_chat_members m WHERE m.org_id = c.org_id
        AND m.chat_id = c.chat_id AND m.principal_kind = 'person'
        AND m.person_id <> ${owner})
    ORDER BY c.chat_id`.pipe(toSql);
  return direct.length === chats.length;
});
const reasons = {
  "already-on-default": "The default branch already has the same content.",
  "default-changed": "The default branch changed this path.",
  "default-removed": "The default branch removed this path.",
  "after-cut-over": "This version changed after the cut-over.",
  "shadow-removed": "The shadow deleted this path; rescue never deletes.",
  "origin-unproved": "Its origin before the cut-over could not be proved.",
  "path-not-allowed": "This path or file type is not allowed.",
  unreadable: "Memory cannot read this note.",
  "id-clash": "Its note ID clashes with another note.",
  secret: "The path or note looks like it contains a secret.",
};

type Row = {
  path: string | null;
  date: string;
  bytes: number;
  decision: "land" | "skip";
  reason: keyof typeof reasons | null;
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const validSha = (sha: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha);
const refuse = (reason: string) => new ShadowRescueRefused({ reason });

const plan = Effect.fn("ShadowRescue.plan")(function* (input: {
  org?: string | undefined;
  agent?: string | undefined;
}) {
  const config = yield* Config.MemoryConfig;
  const memory = yield* MemoryModule.Memory;
  const fs = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const scanner = yield* Scan.KinSecretScan;
  const publisher = yield* Writer.MemoryShadowRescueWriter;
  const matches = config.repositories.filter(
    ({ orgId }) => input.org === undefined || orgId === input.org,
  );
  if (matches.length !== 1)
    return yield* refuse(
      matches.length ? "Name the company with --org." : "No configured memory repository matches.",
    );
  const { orgId, repoUrl } = matches[0]!;
  const { writer } = yield* memory.checkoutPaths(orgId);
  for (const relative of [".git", ".git/objects", ".git/refs"]) {
    const entry = yield* fs.lstat(`${writer}/${relative}`).pipe(Effect.option);
    if ((entry._tag === "Some" ? entry.value.type : undefined) !== "Directory")
      return yield* refuse("No intact local memory checkout; sync it with the server first.");
  }
  const leads = (yield* sql<{ agent: string; owner: string; branch: string; tip: string }>`
    SELECT l.agent_id AS agent, a.owner_person_id AS owner, h.branch, h.head AS tip
    FROM kin_memory_heads h
    JOIN kin_leads l ON l.org_id = h.org_id AND h.branch = 'kin/shadow/' || l.agent_id
    JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id AND a.retired_at IS NULL
    WHERE h.org_id = ${orgId} ORDER BY l.agent_id`).filter(
    ({ agent, branch }) =>
      input.agent === undefined || input.agent === agent || input.agent === branch,
  );
  if (leads.length !== 1)
    return yield* refuse(
      leads.length
        ? "Name the lead or shadow branch with --agent."
        : "No recorded shadow for a matching live lead.",
    );
  const { agent, owner, branch, tip } = leads[0]!;
  const git = (args: ReadonlyArray<string>) =>
    memoryGit(writer, args).pipe(Effect.map((line) => line.trim()));
  if (
    !validSha(tip) ||
    !/^[A-Za-z0-9_-]+$/.test(agent) ||
    branch !== MemoryModule.shadowBranch(agent) ||
    (yield* git(["rev-parse", "--verify", `refs/heads/${branch}`]).pipe(
      Effect.orElseSucceed(() => ""),
    )) !== tip
  )
    return yield* refuse("The shadow ref does not match its recorded head.");
  if ((yield* memory.purgeInFlight(orgId)) !== undefined)
    return yield* refuse("A memory purge is in flight.");

  const [cutOver] = yield* sql<{ at: string }>`SELECT created_at AS at
    FROM kin_sql_migrations WHERE migration_id = 35`;
  const cutMs = cutOver === undefined ? NaN : utcMs(cutOver.at);
  if (!Number.isFinite(cutMs))
    return yield* refuse("K035 has no valid cut-over time in this database.");
  const main = config.defaultBranch ?? "main";
  const ref = `refs/heads/${main}`;
  const [head = "", advertisedRef] = (yield* git(["ls-remote", "--", repoUrl, ref])).split(/\s+/);
  if (!validSha(head) || advertisedRef !== ref)
    return yield* refuse("The remote default branch is missing.");
  const anchor = yield* memory.anchor(orgId, main);
  if (
    !validSha(anchor) ||
    (head !== anchor &&
      !(yield* git(["merge-base", "--is-ancestor", anchor, head]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )))
  )
    return yield* refuse(
      "The remote default branch differs from the local anchor; sync before planning again.",
    );

  // Git's second-resolution cutoff is inclusive; K035's own second is not eligible.
  const early = yield* git(["rev-list", "-1", `--before=@${Math.ceil(cutMs / 1000) - 1}`, tip]);
  const bases = yield* git(["merge-base", "--all", head, early || tip]).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((output) => output.split("\n").filter(Boolean)),
  );
  if (bases.length !== 1 || !validSha(bases[0]!))
    return yield* refuse("The shadow and default branch have no single shared base.");

  const tree = (commit: string) =>
    readTree(orgId, writer, commit).pipe(
      Effect.map((entries) => new Map(entries.map((entry) => [entry.relative, entry]))),
    );
  const base = yield* tree(bases[0]!);
  const shadow = early ? yield* tree(early) : base;
  const latest = early === tip ? shadow : yield* tree(tip);
  const mainTree = yield* tree(head);
  const headPaths = [...mainTree.keys()];
  const headFiles = yield* readFiles(orgId, writer, head);
  const shadowFiles = early ? yield* readFiles(orgId, writer, early) : new Map<string, Buffer>();
  const latestFiles = early === tip ? shadowFiles : yield* readFiles(orgId, writer, tip);
  const signature = (entry: { sha: string; mode: string } | undefined) =>
    entry && `${entry.mode}:${entry.sha}`;
  const files = new Map<string, string>();
  const entries: Row[] = [];
  const claims = new Map<string, string>();
  const landedRows = new Map<string, Row>();
  const caseCounts = new Map<string, number>();
  const regular = (mode: string | undefined) => mode === "100644" || mode === "100755";
  const scan = (path: string, content: Uint8Array) =>
    scanner.scan({ orgId, files: [{ path, content }] });
  for (const path of [...new Set([...base.keys(), ...shadow.keys(), ...latest.keys()])].sort()) {
    const was = signature(base.get(path));
    const then = signature(shadow.get(path));
    const last = signature(latest.get(path));
    if (was === then && then === last) continue;
    const pathSecret = (yield* scan(path, new Uint8Array())).length > 0;
    const rowAt = Effect.fnUntraced(function* (
      commit: string,
      bytes: Buffer | undefined,
      reason: Row["reason"],
    ) {
      const date = yield* git([
        "log",
        "-1",
        "--full-history",
        "--format=%cI",
        commit,
        "--",
        `:(literal)${path}`,
      ]);
      const why = pathSecret ? "secret" : reason;
      const row: Row = {
        path: pathSecret ? null : path,
        date,
        bytes: bytes?.length ?? 0,
        decision: why === null ? "land" : "skip",
        reason: why,
      };
      entries.push(row);
      return row;
    });
    if (then !== last) yield* rowAt(tip, latestFiles.get(path), "after-cut-over");
    if (was === then) continue;
    const bytes = shadowFiles.get(path);
    const now = signature(mainTree.get(path));
    let reason: Row["reason"] = "path-not-allowed";
    if (!pathSecret && then === undefined) reason = "shadow-removed";
    else if (
      !pathSecret &&
      isItemPath(path) &&
      (yield* publisher.allowsPath(orgId, writer, path)) &&
      regular(shadow.get(path)?.mode) &&
      bytes !== undefined
    ) {
      const text = withoutQuote(bytes.toString("utf8"));
      if (
        now === then ||
        (regular(mainTree.get(path)?.mode) && headFiles.get(path)?.equals(Buffer.from(text)))
      )
        reason = "already-on-default";
      else if (now !== was) reason = now === undefined ? "default-removed" : "default-changed";
      else if (
        headPaths.some(
          (other) =>
            other !== path &&
            (other.toLowerCase() === path.toLowerCase() ||
              path.startsWith(`${other}/`) ||
              other.startsWith(`${path}/`)),
        )
      )
        reason = "default-changed";
      else {
        const item = yield* parseFrontMatter(orgId, path, text).pipe(Effect.result);
        const id = yield* MemoryModule.admittedId(orgId, path, "100644", bytes);
        if (item._tag === "Failure" || id === undefined) reason = "unreadable";
        else if ((yield* scan(path, Buffer.from(text))).length > 0) reason = "secret";
        else if (!(yield* provenOrigin(orgId, cutMs, agent, owner, item.success.frontMatter)))
          reason = "origin-unproved";
        else {
          files.set(path, text);
          claims.set(path, id);
          const key = path.toLowerCase();
          caseCounts.set(key, (caseCounts.get(key) ?? 0) + 1);
          reason = null;
        }
      }
    }
    const row = yield* rowAt(early, bytes, reason);
    if (reason === null) landedRows.set(path, row);
  }
  for (const [path, row] of landedRows) {
    if ((caseCounts.get(path.toLowerCase()) ?? 0) < 2) continue;
    files.delete(path);
    row.decision = "skip";
    row.reason = "path-not-allowed";
  }
  const reserved = new Map<string, string>();
  for (const { relative, mode } of mainTree.values()) {
    const bytes = headFiles.get(relative);
    const id =
      bytes === undefined
        ? undefined
        : yield* MemoryModule.admittedId(orgId, relative, mode, bytes);
    if (id !== undefined) reserved.set(relative, id);
  }
  // Removing a clashing edit restores the original ID at its path, which can reveal another clash.
  for (;;) {
    const count = new Map<string, number>();
    for (const [path, id] of reserved)
      if (!files.has(path)) count.set(id, (count.get(id) ?? 0) + 1);
    for (const [path, id] of claims) if (files.has(path)) count.set(id, (count.get(id) ?? 0) + 1);
    const clashing = [...claims].filter(
      ([path, id]) => files.has(path) && (count.get(id) ?? 0) > 1,
    );
    if (clashing.length === 0) break;
    for (const [path] of clashing) {
      files.delete(path);
      const row = landedRows.get(path)!;
      row.decision = "skip";
      row.reason = "id-clash";
    }
  }
  const fingerprint = shortHash(
    yield* encodeJson([orgId, repoUrl, branch, cutMs, tip, early, head, entries]),
    20,
  );
  return {
    orgId,
    writer,
    repoUrl,
    agent,
    tip,
    head,
    headFiles,
    files,
    preview: {
      entries,
      land: files.size,
      skip: entries.length - files.size,
      fingerprint,
      commit: undefined as string | undefined,
    },
  };
});

const recovery = Layer.succeed(MemoryModule.MemoryRecoveryHooks, {
  notify: Effect.fn("ShadowRescue.notify")(() => Effect.void),
});
export const runShadowRescue = Effect.fn("ShadowRescue.run")(function* (input: {
  stateDir: string;
  org?: string | undefined;
  agent?: string | undefined;
  fingerprint?: string | undefined;
  directMainPush: boolean;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const stateDir = yield* fs.realPath(input.stateDir);
  const dbPath = path.join(stateDir, "statev2.sqlite");
  const repositories = yield* Config.configuredRepositories;
  const dependencies = Writer.shadowRescueLayer.pipe(
    Layer.provideMerge(Scan.layer),
    Layer.provideMerge(MemoryModule.layer.pipe(Layer.provide(recovery))),
    Layer.provide(recovery),
    Layer.provideMerge(
      Config.layerForState(stateDir, repositories, { directMainPush: input.directMainPush }),
    ),
    Layer.provideMerge(NodeSqlite.layer({ filename: dbPath, readonly: true })),
    Layer.provideMerge(Vcs.layer),
  );
  if (input.fingerprint !== undefined) {
    yield* acquireServerOwnership(path.join(stateDir, "server-runtime.json")).pipe(
      Effect.catchTags({
        ServerAlreadyRunningError: () =>
          Effect.fail(refuse("Stop the server before landing; this state directory is owned.")),
        OlderBootServiceError: () =>
          Effect.fail(refuse("Stop the older background service before landing.")),
      }),
      Effect.provide(ProcessRunner.layer),
    );
  }
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const result = yield* sql.withTransaction(plan(input));
    if (input.fingerprint === undefined) return result.preview;
    if (input.fingerprint !== result.preview.fingerprint)
      return yield* refuse("Plan fingerprint changed; run plan again.");
    if (result.files.size === 0) return result.preview;
    const publisher = yield* Writer.MemoryShadowRescueWriter;
    const publish = {
      ...result,
      message: `kin(${result.agent}): one-time rescue of pre-cut-over shadow notes\n\nKin-Shadow-Source: ${result.tip}\nKin-Request: ${result.preview.fingerprint}\n`,
    };
    if (input.directMainPush) {
      const commit = yield* publisher.publish(result.orgId, publish);
      return { ...result.preview, commit };
    }
    const base = (yield* Config.MemoryConfig).defaultBranch ?? "main";
    const branch = `kin/rescue/${result.agent}-${result.preview.fingerprint}`;
    const { commit, alreadyPublished } = yield* publisher.pushReviewBranch(result.orgId, {
      ...publish,
      branch,
    });
    return {
      ...result.preview,
      commit,
      pullRequest: {
        branch,
        base,
        alreadyPublished,
        files: ["INDEX.md", ...result.files.keys()],
        merge: `Open a pull request from ${branch} into ${base} in the memory repository and merge it. The server will adopt the merge on its normal sync.`,
        abandon:
          "To abandon the rescue, close its pull request if opened and delete its branch. No other refs or database records changed. You can delete any earlier rescue branch you no longer intend to merge.",
      },
    };
  }).pipe(Effect.provide(dependencies));
}, Effect.scoped);

export const formatShadowPlan = (plan: Effect.Success<ReturnType<typeof runShadowRescue>>) => {
  if ("pullRequest" in plan) {
    const { branch, alreadyPublished, files, merge, abandon } = plan.pullRequest;
    return [
      `${alreadyPublished ? "Already published" : "Published"} review branch: ${branch}`,
      `Rescue commit: ${plan.commit}`,
      ...files.map((path) => JSON.stringify(path)),
      merge,
      abandon,
    ].join("\n");
  }
  return [
    ...plan.entries.map(
      (row) =>
        `${row.decision}  ${JSON.stringify(row.path ?? "[redacted]")}  ${row.date}  ${row.bytes} bytes${row.reason === null ? "" : `  ${reasons[row.reason]}`}`,
    ),
    `Land: ${plan.land}; skip: ${plan.skip}${plan.land > 0 ? "; INDEX.md regenerated with the notes" : ""}.`,
    ...(plan.commit ? [`Landed commit: ${plan.commit}`] : []),
    `Plan fingerprint: ${plan.fingerprint}`,
  ].join("\n");
};
