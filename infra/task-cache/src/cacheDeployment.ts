export const upstreamCache = {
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
} as const;

export const avalonCache = {
  repository: "Questili/avalon-flow",
  branch: "main",
  stack: "AvalonFlowTaskCache",
  name: "avalon-flow-task-cache",
  project: "avalon-flow",
  workersDev: "avalonflow",
  stateStore: "avalon-flow-cache-state",
  registry: "avalon-flow-task-cache",
  adopt: false,
  // Matches the scope row: only pushes to main may write.
  pullRequestsWrite: false,
  tracing: false,
} as const;

type Deployment = typeof upstreamCache | typeof avalonCache;

export const cacheDeployment = (avalon = false): Deployment =>
  avalon ? avalonCache : upstreamCache;

export const projectPath = (project: string) => `/projects/${project}`;

export const isCacheEndpoint = (deployment: Deployment, value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  if (!url) return false;
  const [worker, subdomain, domain, tld, extra] = url.hostname.split(".");
  return (
    worker === deployment.name &&
    !!subdomain &&
    (deployment.workersDev === undefined || subdomain === deployment.workersDev) &&
    domain === "workers" &&
    tld === "dev" &&
    extra === undefined &&
    value === `${url.origin}${projectPath(deployment.project)}` &&
    url.protocol === "https:" &&
    !url.port
  );
};

export const isCheckoutCacheEndpoint = (avalon: boolean, endpoint: unknown): endpoint is string =>
  typeof endpoint === "string" && (!avalon || isCacheEndpoint(avalonCache, endpoint));

export function ciCacheMode(env: NodeJS.ProcessEnv, endpoint: unknown) {
  const deployment = [upstreamCache, avalonCache].find(
    ({ repository }) => repository.toLowerCase() === env.GITHUB_REPOSITORY?.toLowerCase(),
  );
  if (
    env.GITHUB_ACTIONS !== "true" ||
    !deployment ||
    !isCacheEndpoint(deployment, endpoint) ||
    env.GITHUB_EVENT_NAME === "pull_request_target"
  )
    return;
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    if (env.T3_TASK_CACHE_HEAD_REPOSITORY?.toLowerCase() !== deployment.repository.toLowerCase())
      return;
    return deployment.pullRequestsWrite && env.GITHUB_BASE_REF === deployment.branch
      ? "read-write"
      : "read";
  }
  return env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === `refs/heads/${deployment.branch}`
    ? "read-write"
    : "read";
}
