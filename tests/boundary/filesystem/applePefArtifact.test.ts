import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

it.each([4, 5, 7])(
  "reports a PEF file cut %i bytes after its magic as a truncated header",
  async (length) => {
    const bytes = Buffer.from("Joy!peff", "latin1").subarray(0, length);
    expect(classifyArtifactBytesAtPath("ClassicApp", bytes)).toEqual({
      kind: "container",
      format: "apple-pef",
    });
    const root = await createTestTempDirectory("rea-pef-cut-header-");
    const path = join(root, "ClassicApp");
    await writeFile(path, bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "apple-pef" },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "apple-pef",
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 40 },
      },
    });
  },
);
