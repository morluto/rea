import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { artifactRangeReads } from "../../../tests/fixtures/artifactRangeReads.js";
import {
  elfExportImage,
  peExportImage,
} from "../../../tests/fixtures/binaryDiagnostics/nativeExports.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { AnalysisArtifactChangedError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { inspectNativeExportsInputSchema } from "../../domain/native/nativeExports.js";
import { NativeExportsProvider } from "./NativeExportsProvider.js";

const distantPeExportsFixture = (): Buffer => {
  const small = peExportImage({
    functions: [{ rva: 0x1040 }, { forwarder: "NTDLL.RtlAllocateHeap" }],
    names: [
      { name: "ExportedOne", index: 0 },
      { name: "ForwardedTwo", index: 1 },
    ],
  });
  const sectionShift = 0x2000;
  const out = Buffer.alloc(sectionShift + 0x400);
  small.copy(out, 0, 0, 0x400);
  small.copy(out, sectionShift, 0x400, 0x800);
  const sectionPointerToRawDataOffset = 152 + 112 + 16 * 8 + 20;
  out.writeUInt32LE(sectionShift, sectionPointerToRawDataOffset);
  return out;
};

const distantElfExportsFixture = (): Buffer =>
  elfExportImage({
    symbols: Array.from({ length: 180 }, (_, index) => ({
      name: `exported_symbol_${String(index).padStart(3, "0")}`,
      version: index === 0 ? 2 : 1,
    })),
    versionDefinitions: ["LIB_1.0"],
    versionRequirements: [{ index: 2, name: "GLIBC_2.2.5" }],
  });

const inspectWithReads = async (
  path: string,
  shortAt?: number,
): Promise<{
  readonly result: Awaited<ReturnType<NativeExportsProvider["inspect"]>>;
  readonly probe: ReturnType<typeof artifactRangeReads>;
}> => {
  const probe = artifactRangeReads(shortAt);
  const provider = new NativeExportsProvider({ fileSystem: probe.fileSystem });
  try {
    const result = await provider.inspect(
      inspectNativeExportsInputSchema.parse({ path }),
    );
    return { result, probe };
  } finally {
    await provider.close();
  }
};

describe("NativeExportsProvider read-coverage integrity", () => {
  it("serves compact <=4KB PE and ELF export fixtures from the retained prefix with no extra range reads", async () => {
    const root = await createTestTempDirectory("rea-native-exports-prefix-");
    const pePath = join(root, "compact.dll");
    const elfPath = join(root, "compact.so");
    await writeFile(
      pePath,
      peExportImage({
        functions: [{ rva: 0x1040 }],
        names: [{ name: "CompactFn", index: 0 }],
      }),
    );
    await writeFile(
      elfPath,
      elfExportImage({ symbols: [{ name: "compact_sym" }] }),
    );

    for (const [path, expectedName] of [
      [pePath, "CompactFn"],
      [elfPath, "compact_sym"],
    ] as const) {
      const { result, probe } = await inspectWithReads(path);
      expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
      if (result.ok) {
        expect(result.value.coverage.status).toBe("complete");
        expect(result.value.exports.map((entry) => entry.name)).toEqual([
          expectedName,
        ]);
      }
      expect(probe.reads).toEqual([]);
      expect(probe.handles.map((handle) => handle.fd)).toEqual([-1]);
    }
  });

  it.each([
    {
      label: "distant PE export directory, strings, and forwarders",
      filename: "distant.dll",
      buildBytes: distantPeExportsFixture,
      expectedCount: 2,
    },
    {
      label: "distant ELF symbol, string, and version tables",
      filename: "distant.so",
      buildBytes: distantElfExportsFixture,
      expectedCount: 180,
    },
  ])(
    "rejects every post-acquisition short read on $label as read-coverage integrity failure",
    async ({ filename, buildBytes, expectedCount }) => {
      const root = await createTestTempDirectory(
        "rea-native-exports-short-read-",
      );
      const path = join(root, filename);
      const bytes = buildBytes();
      expect(bytes.length).toBeGreaterThan(4096);
      await writeFile(path, bytes);
      const expectedSha256 = createHash("sha256").update(bytes).digest("hex");

      const baseline = await inspectWithReads(path);
      expect(
        baseline.result.ok,
        baseline.result.ok ? "" : baseline.result.error.message,
      ).toBe(true);
      if (baseline.result.ok) {
        expect(baseline.result.value.coverage).toMatchObject({
          status: "complete",
          exports: expectedCount,
        });
      }
      expect(baseline.probe.reads.length).toBeGreaterThanOrEqual(2);
      expect(baseline.probe.handles.map((handle) => handle.fd)).toEqual([-1]);

      for (let idx = 0; idx < baseline.probe.reads.length; idx += 1) {
        const { result, probe } = await inspectWithReads(path, idx);
        expect(result.ok, `expected read-coverage failure at read ${idx}`).toBe(
          false,
        );
        if (result.ok) continue;
        expect(result.error).toBeInstanceOf(AnalysisArtifactChangedError);
        expect(result.error.cleanupIncomplete).toBe(false);
        expect(result.error.partialObservation).toEqual({
          kind: "file-snapshot-hash",
          path,
          sha256: expectedSha256,
          bytes: bytes.length,
        });
        expect(projectAnalysisError(result.error)).toMatchObject({
          code: "artifact_changed",
          details: {
            operation: "inspect_native_exports",
            path,
            boundary: "stable-artifact-read",
            integrity_check: "read-coverage",
          },
        });
        expect(probe.handles.map((handle) => handle.fd)).toEqual([-1]);
      }
    },
  );
});
