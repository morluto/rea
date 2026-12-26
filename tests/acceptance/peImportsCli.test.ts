import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { peImportsSchema } from "../../src/domain/native/peImports.js";
import {
  peImportImage,
  peImportFixtureOffset,
  peImportDirectoryAtRva,
  peWithoutImportTableFixture,
} from "../fixtures/binaryDiagnostics/peImports.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { advertisedMcpToolSchemas } from "../fixtures/advertisedMcpTool.js";
import { fileInspectionTest } from "../support/mcp/fileInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeImportsEvidence = toolContract(
  "inspect_pe_imports",
).outputSchema.safeExtend({ normalized_result: peImportsSchema });

for (const bits of [32, 64] as const) {
  cliTest(
    `reads a valid PE${String(bits)} imports across CLI and MCP`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-pe-imports-valid-");
      const call = await cli.sharedMcpCall!();
      const path = join(root, "valid.exe");
      const bytes = peImportImage({ bits });
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-pe-imports", path, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const response = await call("inspect_pe_imports", { path });
      expect(response.isError).not.toBe(true);
      expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
      const report = completeImportsEvidence.parse(
        response.structuredContent,
      ).normalized_result;
      expect(report.bits).toBe(bits);
      expect(report.format).toBe(bits === 64 ? "pe32-plus" : "pe32");
      expect(report.imports[0]?.name).toBe("KERNEL32.dll");
      expect(report.imports[0]?.functions.map((row) => row.name)).toEqual([
        "GetProcAddress",
        "ExitProcess",
      ]);
      expect(report.coverage.status).toBe("complete");
      expect((await readFile(path)).equals(bytes)).toBe(true);
    },
  );
}

cliTest(
  "reports native and managed Linux AMD64 PE imports through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-imports-cli-");
    const call = await cli.sharedMcpCall!();
    for (const managed of [false, true]) {
      const bytes = peImportImage({ bits: 64 });
      const machine = managed ? 0x8664 ^ 0x7b79 : 0x8664;
      bytes.writeUInt16LE(machine, 132);
      if (managed) {
        const cliRva = 0x1700;
        const cliHeader = peImportFixtureOffset(cliRva);
        const cliDirectory = 152 + 112 + 14 * 8;
        bytes.writeUInt32LE(cliRva, cliDirectory);
        bytes.writeUInt32LE(72, cliDirectory + 4);
        bytes.writeUInt32LE(72, cliHeader);
        bytes.writeUInt16LE(2, cliHeader + 4);
        bytes.writeUInt16LE(5, cliHeader + 6);
      }
      const path = join(root, managed ? "managed-linux.dll" : "native.exe");
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-pe-imports", path, "--json"],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const response = await call("inspect_pe_imports", { path });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      for (const value of [result.json, response.structuredContent]) {
        const report = completeImportsEvidence.parse(value).normalized_result;
        expect(report).toMatchObject({
          machine,
          format: "pe32-plus",
          architecture: "amd64",
          bits: 64,
          coverage: { status: "complete" },
        });
        expect(report.imports).toHaveLength(1);
        expect(report.imports[0]?.name).toBe("KERNEL32.dll");
        expect(report.imports[0]?.functions.map((row) => row.name)).toEqual([
          "GetProcAddress",
          "ExitProcess",
        ]);
        expect(report.imphash.md5).toBe("92cef6cc91a85825f3c8a0516517c66f");
      }
    }
  },
);

cliTest(
  "resolves a relative PE path against the working directory",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-imports-cli-rel-");
    const path = join(root, "unsigned.exe");
    const bytes = peWithoutImportTableFixture();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-imports", "unsigned.exe", "--json"],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeImportsEvidence.parse(result.json);
    expect(evidence).toMatchObject({
      confidence: "observed",
      subject: {
        local_path: path,
        identity: {
          format: "pe",
          architecture: "x86_64",
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
      normalized_result: {
        artifact: { path, bytes: bytes.length },
        format: "pe32-plus",
        machine: 0x8664,
        bits: 64,
        architecture: "amd64",
        import_directory: null,
        delay_import_directory: null,
        imports: [],
        delay_imports: [],
        imphash: { algorithm: "pefile", md5: null },
        coverage: {
          status: "complete",
          examined_dlls: 0,
          imports: 0,
          delay_imports: 0,
        },
      },
    });
  },
);

fileInspectionTest(
  "advertises PE imports and reads them from an advertised schema",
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
    const app = join(root, "app.exe");
    await writeFile(app, peImportImage({ bits: 64 }));
    const response = await client.callTool(
      { name: "inspect_pe_imports", arguments: { path: app } },
      { toolDefinition: advertised },
    );
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeImportsEvidence.parse(response.structuredContent);
    expect(evidence.normalized_result.format).toBe("pe32-plus");
    expect(evidence.normalized_result.imports[0]?.name).toBe("KERNEL32.dll");
    expect(
      evidence.normalized_result.imports[0]?.functions.map((row) => row.name),
    ).toEqual(["GetProcAddress", "ExitProcess"]);
  },
);

cliTest(
  "keeps the last complete import descriptor at the RVA ceiling in a fresh process",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-imports-ceiling-");
    const path = join(root, "last.exe");
    const rva = 0xffffffec;
    await writeFile(path, peImportDirectoryAtRva("standard", rva));
    const result = await cli.run({
      arguments: ["inspect-pe-imports", path, "--json"],
      freshProcess: true,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_pe_imports", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
    const report = completeImportsEvidence.parse(result.json).normalized_result;
    expect(report.import_directory?.rva).toBe(rva);
    expect(report.import_directory?.locations).toHaveLength(1);
    expect(report.imports).toHaveLength(1);
    expect(report.coverage.status).toBe("partial");
    expect(report.imphash.md5).toBeNull();
  },
);
