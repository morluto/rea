import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";

import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const cacheFile = (root: string) =>
  `${root}/incur/updates/${encodeURIComponent(PRODUCT_IDENTITY.packageName)}.json`;

cliTest.skipIf(process.platform === "win32").for([
  { cache: "missing", flag: "--dry-run" },
  { cache: "stale", flag: "--dry-run=true" },
])(
  "terminal uninstall previews leave a $cache update cache untouched",
  async ({ cache, flag }, { cli }) => {
    const workspace = await createTestWorkspace("rea-uninstall-update-");
    try {
      const cacheRoot = "home/cache";
      const file = cacheFile(cacheRoot);
      const stale = JSON.stringify({ checkedAt: 0, latest: "999.1.0" });
      if (cache === "stale") await workspace.write(file, stale);
      const result = await cli.run({
        arguments: ["uninstall", flag],
        terminal: true,
        cwd: workspace.home,
        environment: {
          ...(await registrationEnvironment(workspace.home)),
          XDG_CACHE_HOME: workspace.path(cacheRoot),
          npm_config_registry: "http://127.0.0.1:9/",
        },
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("planned");
      const contents = readFile(workspace.path(file), "utf8");
      if (cache === "stale") {
        await expect(contents).resolves.toBe(stale);
        expect(result.stdout).toContain("999.1.0");
      } else await expect(contents).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await removeTestWorkspace(workspace.root);
    }
  },
);

cliTest(
  "the detached update check takes precedence over installation and records the latest version",
  async ({ cli }) => {
    const workspace = await createTestWorkspace("rea-update-check-");
    const requests: string[] = [];
    const registry = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ "dist-tags": { latest: "999.1.0" } }));
    });
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    try {
      const { port } = registry.address() as AddressInfo;
      const result = await cli.run({
        arguments: ["--incur-update-check", "--update"],
        freshProcess: true,
        environment: {
          ...workspace.environment,
          XDG_CACHE_HOME: workspace.path("cache"),
          npm_config_cache: workspace.path("npm-cache"),
          npm_config_prefix: workspace.path("npm-prefix"),
          npm_config_registry: `http://127.0.0.1:${port}/`,
        },
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
      expect(requests).toEqual([
        `/${encodeURIComponent(PRODUCT_IDENTITY.packageName)}`,
      ]);
      const cache = JSON.parse(
        await readFile(cacheFile(workspace.path("cache")), "utf8"),
      ) as { readonly checkedAt: unknown; readonly latest: unknown };
      expect(cache).toEqual({
        checkedAt: expect.any(Number),
        latest: "999.1.0",
      });
    } finally {
      registry.close();
      await removeTestWorkspace(workspace.root);
    }
  },
);

cliTest(
  "an unreachable registry leaves the update cache unwritten and the check silent",
  async ({ cli }) => {
    const workspace = await createTestWorkspace("rea-update-check-");
    try {
      const result = await cli.run({
        arguments: ["--incur-update-check"],
        freshProcess: true,
        environment: {
          ...workspace.environment,
          XDG_CACHE_HOME: workspace.path("cache"),
          npm_config_registry: "http://127.0.0.1:9/",
        },
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
      await expect(
        readFile(cacheFile(workspace.path("cache")), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await removeTestWorkspace(workspace.root);
    }
  },
);
