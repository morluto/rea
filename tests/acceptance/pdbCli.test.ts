import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { pe } from "../../src/domain/binaryTarget.fixture.js";
import {
  PDB_FIXTURE_IDENTITY,
  pdbFile,
} from "../../src/native/pdb/Pdb.fixture.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const { outputSchema } = toolContract("inspect_pdb");

cliTest(
  "matches a PDB to its image and lists modules identically over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pdb-cli-");
    const path = join(root, "app.pdb");
    const pePath = join(root, "app.exe");
    const bytes = pdbFile();
    await writeFile(path, bytes);
    await writeFile(
      pePath,
      pe(0x8664, 64, 0x0022, false, {
        guid: PDB_FIXTURE_IDENTITY.guid,
        age: PDB_FIXTURE_IDENTITY.age,
      }),
    );
    const result = await cli.run({
      arguments: [
        "inspect-pdb",
        "app.pdb",
        "--pe-path",
        "app.exe",
        "--offset",
        "1",
        "--limit",
        "2",
        "--json",
      ],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = outputSchema.parse(result.json);
    expect(evidence).toMatchObject({
      operation: "inspect_pdb",
      caller_input_path: "app.pdb",
      caller_input_paths: { pe_path: "app.exe" },
    });
    expect(evidence.normalized_result).toMatchObject({
      identity: PDB_FIXTURE_IDENTITY,
      pe_match: { status: "match", differences: [] },
      coverage: { modules: { status: "complete", total: 4 } },
      page: { returned: 2, total: 4, next_offset: 3 },
      modules: [
        {
          index: 1,
          object_file: { text: "C:\\VC\\lib\\x64\\MSVCRT.lib" },
        },
        { index: 2, name: { text: "Import:KERNEL32.dll" } },
      ],
    });

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pdb", {
      path: evidence.normalized_result.artifact.path,
      pe_path: evidence.normalized_result.pe_match?.pe?.artifact.path,
      offset: 1,
      limit: 2,
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      outputSchema.parse(response.structuredContent).normalized_result,
    ).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const truncated = join(root, "truncated.pdb");
    await writeFile(truncated, bytes.subarray(0, 1024));
    const refused = await cli.run({
      arguments: ["inspect-pdb", truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: {
        operation: "inspect_pdb",
        path: truncated,
        failure_kind: "truncated",
        format: "pdb",
      },
    });
    const mcpRefused = await call("inspect_pdb", { path: truncated });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      "inspect_pdb",
    );
  },
);
