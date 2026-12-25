import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { runOwnedCommand } from "../../../src/process/OwnedCommand.js";

it("checks MCP stdio idle release and restart through the launcher module", async () => {
  const result = await runOwnedCommand(
    {
      command: process.execPath,
      arguments: ["--test", "scripts/lib/mcp-idle-front.test.mjs"],
      cwd: process.cwd(),
      hostEnvironment: process.env,
      runId: `rea-stdio-idle-${randomUUID()}`,
    },
    { timeoutMs: 30_000, diagnosticBytes: 64 * 1024, acceptNonZeroExit: true },
  );
  expect(result.exitCode, result.stdout.text + result.stderr.text).toBe(0);
});
