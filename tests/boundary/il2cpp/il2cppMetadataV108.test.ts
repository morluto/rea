import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AnalysisTargetFailureError } from "../../../src/domain/analysisErrorCore.js";
import { Il2cppMetadataProvider } from "../../../src/il2cpp/Il2cppMetadataProvider.js";
import { inspectIl2cppMetadataV108 } from "../../../src/il2cpp/Il2cppMetadataV108.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const version108Prefix = (length: number): Buffer => {
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32LE(0xfab11baf, 0);
  bytes.writeUInt32LE(108, 4);
  return bytes;
};

it.each([8, 499])(
  "reports a cut version 108 header after the magic as truncated (%i bytes)",
  async (length) => {
    const bytes = version108Prefix(length);
    const failure = {
      kind: "truncated",
      format: "il2cpp-metadata",
      detail: `truncated-header: the file has ${length} bytes, fewer than the 500-byte header expected for version 108`,
    };
    await expect(inspectIl2cppMetadataV108(bytes)).rejects.toMatchObject({
      reason: "truncated-header",
      failure,
    });
    const root = await createTestTempDirectory("rea-il2cpp-v108-short-");
    const path = join(root, "global-metadata.dat");
    await writeFile(path, bytes);
    const provider = new Il2cppMetadataProvider();
    try {
      const result = await provider.inspect({ path });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
      expect(result.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        failure,
      });
    } finally {
      await provider.close();
    }
  },
);
