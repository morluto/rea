import { readdir } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import {
  connectLocalToolsMcp,
  localToolsMcpEnvironment,
} from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const useJobCache = async () => {
  const cache = await createTestTempDirectory("rea-mcp-job-cache-");
  vi.stubEnv("GITHUB_ACTIONS", "true");
  vi.stubEnv("NODE_COMPILE_CACHE", cache);
  vi.stubEnv("NODE_V8_COVERAGE", undefined);
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", undefined);
  return cache;
};

it("starts the stdio MCP server with the Actions job cache", async () => {
  const cache = await useJobCache();
  await connectLocalToolsMcp();
  expect(await readdir(cache)).not.toHaveLength(0);
});

it("keeps stdio MCP cache overrides, coverage and cold starts independent", async () => {
  const cache = await useJobCache();
  const selected = "selected-cache";
  expect(localToolsMcpEnvironment().NODE_COMPILE_CACHE).toBe(cache);
  expect(
    localToolsMcpEnvironment({ NODE_COMPILE_CACHE: selected })
      .NODE_COMPILE_CACHE,
  ).toBe(selected);
  expect(
    localToolsMcpEnvironment({ NODE_V8_COVERAGE: "coverage" }),
  ).not.toHaveProperty("NODE_COMPILE_CACHE");
  expect(
    localToolsMcpEnvironment({ NODE_DISABLE_COMPILE_CACHE: "1" }),
  ).not.toHaveProperty("NODE_COMPILE_CACHE");

  vi.stubEnv("GITHUB_ACTIONS", "false");
  expect(localToolsMcpEnvironment()).not.toHaveProperty("NODE_COMPILE_CACHE");
});
