import { expect, it } from "vitest";

import { createCommandCli } from "../../support/cli/commandCli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

it("applies token controls to discovery failures", async () => {
  const windowed = await serveInProcessCli(createCommandCli(), [
    "completions",
    "bogus",
    "--token-limit",
    "1",
  ]);
  expect(windowed.exitCode).toBe(1);
  expect(windowed.stdout).toContain("[truncated: showing tokens 0–");

  const counted = await serveInProcessCli(createCommandCli(), [
    "completions",
    "bogus",
    "--token-count",
  ]);
  expect(counted.exitCode).toBe(1);
  expect(counted.stdout).toMatch(/^[0-9]+\n$/u);
});
