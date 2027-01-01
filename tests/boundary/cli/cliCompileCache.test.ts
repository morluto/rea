import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { actionsCompileCache } from "../../support/actionsCompileCache.js";
import {
  cliTest,
  createTestCli,
  withCliCompileCache,
} from "../../support/cli/cliFixture.js";

it("leaves the Actions job cache intact when a worker fails", async () => {
  const cache = await createTestTempDirectory("rea-job-cache-");
  await mkdir(join(cache, "existing"));
  const failure = new Error("worker failed");
  await expect(
    withCliCompileCache(
      { GITHUB_ACTIONS: "true", NODE_COMPILE_CACHE: cache },
      async (path) => {
        expect(path).toBe(cache);
        throw failure;
      },
    ),
  ).rejects.toBe(failure);
  expect(await readdir(cache)).toEqual(["existing"]);
});

it.each([
  { GITHUB_ACTIONS: "false" },
  { NODE_COMPILE_CACHE: undefined },
  { NODE_COMPILE_CACHE: "relative" },
  { NODE_V8_COVERAGE: "coverage" },
  { NODE_DISABLE_COMPILE_CACHE: "1" },
])("cleans up a private worker cache for %j", async (override) => {
  const cache = await createTestTempDirectory("rea-other-cache-");
  let used = "";
  const environment = {
    GITHUB_ACTIONS: "true",
    NODE_COMPILE_CACHE: cache,
    ...override,
  };
  await withCliCompileCache(environment, async (path) => {
    expect(path).not.toBe(environment.NODE_COMPILE_CACHE);
    await mkdir(path);
    used = path;
  });
  expect(used).not.toBe("");
  await expect(readdir(used)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(cache)).toEqual([]);
});

cliTest(
  "reuses a CLI compile cache and preserves a caller-selected cache",
  async ({ cli, cliCompileCache }) => {
    const jobCache = actionsCompileCache(process.env);
    if (jobCache !== undefined) expect(cliCompileCache).toBe(jobCache);

    const cached = await cli.run({ arguments: ["--version"] });
    expect(cached.exitCode).toBe(0);
    expect(cached.stdout).toContain(PRODUCT_IDENTITY.packageVersion);
    expect(await readdir(cliCompileCache)).not.toHaveLength(0);

    const selected = await createTestTempDirectory("rea-cli-selected-cache-");
    const overridden = await cli.run({
      arguments: ["--version"],
      environment: { NODE_COMPILE_CACHE: selected },
    });
    expect(overridden.exitCode).toBe(0);
    expect(overridden.stdout).toBe(cached.stdout);
    expect(await readdir(selected)).not.toHaveLength(0);
  },
);

cliTest(
  "collects requested child coverage without populating the fixture cache",
  async ({ processes }) => {
    const cache = await createTestTempDirectory("rea-cli-coverage-cache-");
    const coverage = await createTestTempDirectory("rea-cli-child-coverage-");
    const cli = createTestCli(processes, cache);
    const result = await cli.run({
      arguments: ["--version"],
      environment: { NODE_V8_COVERAGE: coverage },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(PRODUCT_IDENTITY.packageVersion);
    expect(await readdir(cache)).toEqual([]);
    expect(
      (await readdir(coverage)).some((path) => path.endsWith(".json")),
    ).toBe(true);
  },
);

cliTest("preserves a caller's cold CLI launch", async ({ processes }) => {
  const cache = await createTestTempDirectory("rea-cli-disabled-cache-");
  const cli = createTestCli(processes, cache);
  const result = await cli.run({
    arguments: ["--version"],
    environment: { NODE_DISABLE_COMPILE_CACHE: "1" },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(PRODUCT_IDENTITY.packageVersion);
  expect(await readdir(cache)).toEqual([]);
});
