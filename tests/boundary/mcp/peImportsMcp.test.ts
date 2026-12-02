import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { peImportsSchema } from "../../../src/domain/native/peImports.js";
import {
  peImportImage,
  peImportDirectoryAtRva,
  peImportDirectoryMappingStops,
} from "../../fixtures/binaryDiagnostics/peImports.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

// Complete delivery is the harness default for these calls.
const completeImportsEvidence = toolContract(
  "inspect_pe_imports",
).outputSchema.safeExtend({ normalized_result: peImportsSchema });

fileInspectionTest(
  "advertises inspect_pe_imports and reads named imports",
  async ({ client }) => {
    const { toolDefinition: advertised } = await advertisedMcpToolSchemas(
      client,
      "inspect_pe_imports",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-pe-imports-mcp-");
    const path = join(root, "app.exe");
    await writeFile(path, peImportImage({ bits: 64 }));
    const response = await client.callTool(
      { name: "inspect_pe_imports", arguments: { path } },
      { toolDefinition: advertised },
    );
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeImportsEvidence.parse(response.structuredContent);
    expect(evidence.normalized_result.format).toBe("pe32-plus");
    expect(evidence.normalized_result.imports[0]?.name).toBe("KERNEL32.dll");
    expect(
      evidence.normalized_result.imports[0]?.functions.map((row) => row.name),
    ).toEqual(["GetProcAddress", "ExitProcess"]);
    for (const [label, bytes, rva] of [
      ["rva", peImportDirectoryAtRva("standard", 0xfffffff0), 0xfffffff0],
      ["mapping", peImportDirectoryMappingStops("standard", 0), 0x40000000],
    ] as const) {
      const partialPath = join(root, `invalid-first-descriptor-${label}.exe`);
      await writeFile(partialPath, bytes);
      const partial = await client.callTool(
        { name: "inspect_pe_imports", arguments: { path: partialPath } },
        { toolDefinition: advertised },
      );
      expect(partial.isError, JSON.stringify(partial.content)).not.toBe(true);
      const partialReport = completeImportsEvidence.parse(
        partial.structuredContent,
      ).normalized_result;
      expect(partialReport.import_directory).toMatchObject({
        rva,
        locations: [],
      });
      expect(partialReport.coverage.status).toBe("partial");
      expect(partialReport.imphash.md5).toBeNull();
    }
  },
);
