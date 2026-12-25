import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { windowsMinidumpFixture } from "../../src/native/minidump/WindowsMinidump.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const contract = toolContract("inspect_windows_minidump");

cliTest(
  "agrees on recorded minidump evidence across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-minidump-cli-");
    const path = join(root, "crash.dmp");
    const { bytes, stackRva } = windowsMinidumpFixture();
    await writeFile(path, bytes);
    const expectedDigest = createHash("sha256").update(bytes).digest("hex");

    const result = await cli.run({
      arguments: ["inspect-windows-minidump", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const reply = await call(contract.name, { path });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);

    const observed = contract.outputSchema.parse(result.json);
    const mcp = contract.outputSchema.parse(reply.structuredContent);
    expect(mcp.normalized_result).toEqual(observed.normalized_result);
    expect(mcp.normalized_result).toMatchObject({
      artifact: { path, sha256: expectedDigest, bytes: bytes.length },
      system: { architecture: "amd64" },
      threads: [
        {
          historical_thread_id: 4242,
          stack: { location: { offset: stackRva } },
        },
      ],
      exception: { code: 0xc0000005, historical_thread_id: 4242 },
      coverage: { status: "complete" },
    });
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
