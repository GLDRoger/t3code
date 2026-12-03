// @effect-diagnostics nodeBuiltinImport:off - exercises the checkout marker with isolated files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { cacheDeployment, ciCacheMode, isCacheEndpoint } from "./cacheDeployment.ts";
import { remoteCacheUrl } from "./remoteCache.ts";

const upstream = "https://t3-task-cache.pinglabs.workers.dev/projects/t3code";
const avalon = "https://avalon-flow-task-cache.avalonflow.workers.dev/projects/avalon-flow";

it("keeps the upstream deployment as the default with its original state and resources", () => {
  const deployment = cacheDeployment();
  expect(deployment).toEqual({
    repository: "pingdotgg/t3code",
    branch: "main",
    stack: "T3TaskCache",
    name: "t3-task-cache",
    project: "t3code",
    workersDev: "pinglabs",
    stateStore: undefined,
    registry: "t3-task-cache",
    adopt: true,
    pullRequestsWrite: true,
    tracing: true,
  });
  expect(isCacheEndpoint(deployment, upstream)).toBe(true);
  expect(isCacheEndpoint(deployment, avalon)).toBe(false);
  expect(
    ciCacheMode(
      {
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: deployment.repository,
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
      },
      upstream,
    ),
  ).toBe("read-write");
});

it("isolates Avalon Flow's deployment and refuses the upstream endpoint even with a CI secret", () => {
  const deployment = cacheDeployment(true);
  expect(deployment).toEqual({
    repository: "Questili/avalon-flow",
    branch: "main",
    stack: "AvalonFlowTaskCache",
    name: "avalon-flow-task-cache",
    project: "avalon-flow",
    workersDev: "avalonflow",
    stateStore: "avalon-flow-cache-state",
    registry: "avalon-flow-task-cache",
    adopt: false,
    pullRequestsWrite: false,
    tracing: false,
  });
  expect(isCacheEndpoint(deployment, avalon)).toBe(true);
  expect(isCacheEndpoint(deployment, avalon.replace("avalonflow", "elsewhere"))).toBe(false);
  const push = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: deployment.repository,
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main",
  };
  expect(ciCacheMode(push, upstream)).toBeUndefined();
  expect(ciCacheMode(push, avalon.replace("/avalon-flow", "/t3code"))).toBeUndefined();
  expect(ciCacheMode(push, avalon)).toBe("read-write");
});

it("does not enable the CI hook for fork PRs, missing head identity, or pull_request_target", () => {
  const pull = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "Questili/avalon-flow",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_BASE_REF: "main",
  };
  expect(ciCacheMode(pull, avalon)).toBeUndefined();
  expect(
    ciCacheMode({ ...pull, T3_TASK_CACHE_HEAD_REPOSITORY: "another/avalon-flow" }, avalon),
  ).toBeUndefined();
  const sameRepo = { ...pull, T3_TASK_CACHE_HEAD_REPOSITORY: "Questili/avalon-flow" };
  expect(ciCacheMode(sameRepo, avalon)).toBe("read");
  expect(ciCacheMode({ ...sameRepo, GITHUB_BASE_REF: "topic" }, avalon)).toBe("read");
  expect(
    ciCacheMode({ ...sameRepo, GITHUB_EVENT_NAME: "pull_request_target" }, avalon),
  ).toBeUndefined();
});

it("keeps an Avalon checkout inert until its endpoint is activated", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cache-deployment-"));
  try {
    await NodeFSP.writeFile(NodePath.join(root, "KIN.md"), "");
    const marker = NodePath.join(root, ".task-cache.json");
    await NodeFSP.writeFile(marker, JSON.stringify({ endpoint: upstream }));
    expect(remoteCacheUrl(root, { VP_REMOTE_CACHE_URL: upstream }, root)).toBeUndefined();
    await NodeFSP.writeFile(marker, JSON.stringify({ endpoint: avalon }));
    expect(remoteCacheUrl(root, { VP_REMOTE_CACHE_URL: upstream }, root)).toBeUndefined();
    expect(remoteCacheUrl(root, { VP_REMOTE_CACHE_URL: avalon }, root)).toBe(avalon);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
