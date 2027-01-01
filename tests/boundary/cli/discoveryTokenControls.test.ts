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
  const lines = await run("--format", "jsonl");
  expect(lines.exitCode).toBe(1);
  expect(JSON.parse(lines.stdout)).toMatchObject({
    $rea: "jsonl/v1",
    type: "error",
    ok: false,
    result: { code: expect.any(String), message: expect.any(String) },
  });
  expect(await run("--format", "jsonl", "--token-count")).toEqual(lines);
  const first = await run("--token-limit", "1");
  expect(first.exitCode).toBe(1);
  expect(first.stdout).toContain("[truncated: showing tokens 0–1 of ");
  const next = await run("--token-offset", "1");
  expect(next.exitCode).toBe(1);
  expect(next.stdout).toContain("[truncated: showing tokens 1–");
  expect(await run("--token-offset", "0")).toEqual(full);
});

it("wraps an --update refusal in the full-output failure envelope", async () => {
  const run = (...flags: string[]) =>
    serveInProcessCli(createCommandCli(), ["providers", "--update", ...flags]);
  const full = await run("--json", "--full-output");
  expect(full.exitCode).toBe(1);
  expect(JSON.parse(full.stdout)).toMatchObject({
    ok: false,
    error: {
      code: "UPDATE_FAILED",
      message: expect.stringContaining("rea update"),
    },
    meta: { command: "providers", duration: expect.any(String) },
  });
  const counted = await run("--json", "--full-output", "--token-count");
  expect(counted).toEqual({
    exitCode: 1,
    stdout: `${estimateTokenCount(full.stdout)}\n`,
  });
});
