import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { extendedSymbolInitializers } from "../../src/native/initializers/ExtendedSymbolInitializers.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const contract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_native_initializers",
);

cliTest(
  "retains extended ELF section coordinates through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-extended-symbol-initializers-",
    );
    const call = await cli.sharedMcpCall!();
    const bits = 32;
    const bytes = extendedSymbolInitializers(bits);
    const path = join(root, "elf32.o");
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-native-initializers", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const response = await call("inspect_native_initializers", { path });
    expect(response.isError).not.toBe(true);
    for (const value of [result.json, response.structuredContent]) {
      const evidence = contract.outputSchema.parse(value);
      const report = evidence.normalized_result;
      expect(report).toMatchObject({
        status: "parsed",
        bits,
        coverage: { status: "complete", returned_entries: 2 },
        artifact: {
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
      expect(report.entries[0]).toMatchObject({
        value_va: "0x0",
        value_file_offset: 0x100,
        section: { name: ".text.high_ctor" },
        symbol: { name: "high_ctor" },
        resolution: "symbol_addend",
      });
      expect(report.entries[1]).toMatchObject({
        value_file_offset: 0x110,
        section: { name: ".text.local_ctor" },
        symbol: { name: "local_ctor" },
      });
      expect(evidence.subject).toMatchObject({
        local_path: path,
        identity: { sha256: report.artifact.sha256 },
      });
    }
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
