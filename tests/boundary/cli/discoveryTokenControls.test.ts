import { estimateTokenCount } from "tokenx";
import { expect, it } from "vitest";

import { createCommandCli } from "../../support/cli/commandCli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

it.each([
  ["completions", "bogus"],
  ["completions", "--schema"],
  ["--schema"],
  ["mcp", "--schema"],
  ["missing-fixture", "--schema"],
  ["providers", "--update"],
])("applies token controls to discovery failure %s %s", async (...args) => {
  const run = (...flags: string[]) =>
    serveInProcessCli(createCommandCli(), [...args, ...flags]);
  const full = await run("--format", "toon");
  expect(full.exitCode).toBe(1);
  const counted = await run("--token-count");
  expect(counted).toEqual({
    exitCode: 1,
    stdout: `${estimateTokenCount(full.stdout)}\n`,
  });
  const first = await run("--token-limit", "1");
  expect(first.exitCode).toBe(1);
  expect(first.stdout).toContain("[truncated: showing tokens 0–1 of ");
  const next = await run("--token-offset", "1");
  expect(next.exitCode).toBe(1);
  expect(next.stdout).toContain("[truncated: showing tokens 1–");
  expect(await run("--token-offset", "0")).toEqual(full);
});
