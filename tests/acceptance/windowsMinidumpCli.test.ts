import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  separateStackMinidumpFixture,
  windowsMinidumpFixture,
} from "../../src/native/minidump/WindowsMinidump.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const contract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_windows_minidump",
);

cliTest(
  "agrees on recorded minidump evidence across CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-minidump-cli-");
    const path = join(root, "crash.data");
    const { bytes, stackRva } = windowsMinidumpFixture();
    await writeFile(path, bytes);
    const expectedDigest = createHash("sha256").update(bytes).digest("hex");

    const result = await cli.run({
      arguments: ["inspect-windows-minidump", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const initial = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(initial.exitCode, initial.stderr).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(initial.json).normalized_result,
    );
    const discovery = await call("inspect_artifact", { path });
    expect(discovery.isError, JSON.stringify(discovery)).not.toBe(true);
    const discovered = artifactInspectionResultSchema.parse(
      parseEvidence(discovery.structuredContent).normalized_result,
    );
    for (const entry of [inspection, discovered]) {
      expect(entry.subject.root_format).toBe("windows-minidump");
      expect(entry.next_probes).toContainEqual(
        expect.objectContaining({ operation: contract.name }),
      );
    }
    const reply = await call(contract.name, { path });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);

    const observed = contract.outputSchema.parse(result.json);
    const mcp = contract.outputSchema.parse(reply.structuredContent);
    expect(observed.parameters).toEqual({ path });
    expect(mcp.parameters).toEqual({ path });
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
    const explicit = { path, max_name_bytes: 512 };
    const limitedCli = await cli.run({
      arguments: [
        "inspect-windows-minidump",
        path,
        "--max-name-bytes",
        "512",
        "--json",
      ],
    });
    expect(limitedCli.exitCode, limitedCli.stderr).toBe(0);
    const limitedMcp = await call(contract.name, explicit);
    expect(limitedMcp.isError, JSON.stringify(limitedMcp)).not.toBe(true);
    expect(contract.outputSchema.parse(limitedCli.json).parameters).toEqual(
      explicit,
    );
    expect(
      contract.outputSchema.parse(limitedMcp.structuredContent).parameters,
    ).toEqual(explicit);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "retains declared stack bytes when recorded file locations disagree",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-minidump-cli-");
    const path = join(root, "crash.dmp");
    const { bytes } = separateStackMinidumpFixture(0x7ffe0004n, 8, 0x7ffe0000n);
    await writeFile(path, bytes);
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
    expect(observed.normalized_result).toMatchObject({
      threads: [
        {
          stack: {
            start_address: "0x7ffe0004",
            declared_bytes: 8,
            location: null,
          },
        },
      ],
    });
  },
);
