import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { elfExportImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  inspectNativeExports,
  readNativeExports,
} from "../../support/nativeExports.js";

it("keeps unenumerated ELF dynamic exports unsupported", async () => {
  const root = await createTestTempDirectory("rea-elf-dynamic-exports-");
  for (const encoding of [
    { bits: 64, little: true },
    { bits: 32, little: false },
  ] as const) {
    for (const sectionHeaders of ["null-only", false, true] as const) {
      const path = join(root, `exports-${encoding.bits}-${sectionHeaders}.so`);
      const bytes = elfExportImage({
        ...encoding,
        symbols: [{ name: "exported_answer" }],
        dynamicSegment: true,
        sectionHeaders,
      });
      await writeFile(path, bytes);
      const result = await readNativeExports(path);
      expect(result).toMatchObject({
        format: "elf",
        coverage: {
          status: sectionHeaders === true ? "complete" : "unsupported",
          exports: sectionHeaders === true ? 1 : 0,
        },
        issues: [],
      });
      if (sectionHeaders === true) {
        expect(result.exports).toMatchObject([{ name: "exported_answer" }]);
      } else {
        expect(result.exports).toEqual([]);
        expect(result.coverage.reason).toContain("dynamic segment");
        expect(result.limitations.join(" ")).not.toContain(
          "so it exports no dynamic symbols",
        );
      }
    }
  }
});

it("rejects a non-null reserved ELF symbol", async () => {
  const root = await createTestTempDirectory("rea-elf-null-symbol-");
  for (const encoding of [
    { bits: 64, little: true },
    { bits: 32, little: false },
  ] as const) {
    const path = join(root, `exports-${encoding.bits}.so`);
    const bytes = elfExportImage({
      ...encoding,
      symbols: [{ name: "kept_export" }],
    });
    bytes[0x104] = 1;
    await writeFile(path, bytes);
    const refused = await inspectNativeExports(path);
    if (refused.ok) throw new Error("Expected a malformed symbol refusal");
    expect(projectAnalysisError(refused.error)).toMatchObject({
      code: "unsupported_target",
      details: {
        failure_kind: "malformed",
        reason: expect.stringContaining("null entry"),
      },
    });
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    bytes[0x104] = 0;
    await writeFile(path, bytes);
    const recovered = await readNativeExports(path);
    expect(recovered.exports.map(({ name }) => name)).toEqual(["kept_export"]);
  }
});

it("keeps exports when the ELF null symbol's st_name is nonzero", async () => {
  const root = await createTestTempDirectory("rea-elf-null-st-name-");
  for (const encoding of [
    { bits: 64, little: true },
    { bits: 32, little: false },
  ] as const) {
    const path = join(root, `exports-${encoding.bits}.so`);
    const bytes = elfExportImage({
      ...encoding,
      symbols: [{ name: "kept_export" }],
    });
    if (encoding.little) bytes.writeUInt32LE(0x956, 0x100);
    else bytes.writeUInt32BE(0x956, 0x100);
    await writeFile(path, bytes);
    const result = await readNativeExports(path);
    expect(result.exports.map(({ name }) => name)).toEqual(["kept_export"]);
    expect(result).toMatchObject({
      issues: [],
      coverage: { status: "complete", examined_entries: 1, exports: 1 },
    });
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/symbol 0\b.*0x100\b.*0x956\b/su),
    );
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  }
});
