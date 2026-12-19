import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

it.each([4, 5, 7])(
  "reports a PEF header cut at %i bytes as truncated",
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

it("forbids contradictory tag bytes and a partial sample from claiming a PEF file", async () => {
  const contradictsPeff = Buffer.from("Joy!px", "latin1");
  expect(
    classifyArtifactBytesAtPath("ClassicApp", contradictsPeff).format,
  ).not.toBe("apple-pef");
  const matchingSample = Buffer.from("Joy!pe", "latin1");
  expect(
    classifyArtifactBytesAtPath("ClassicApp", matchingSample, 8).format,
  ).not.toBe("apple-pef");
  const root = await createTestTempDirectory("rea-pef-bad-tag-");
  const path = join(root, "ClassicApp");
  await writeFile(path, contradictsPeff);
  expect(await parseBinaryTarget(path)).not.toMatchObject({
    ok: true,
    value: { format: "apple-pef" },
  });
});
