import { expect, it } from "vite-plus/test";

import { isDevProxiedPath } from "./devProxy.ts";

it("proxies the GitHub App setup callback instead of serving the dev frontend", () => {
  expect(isDevProxiedPath("/api/kin/github-app/created")).toBe(true);
});
