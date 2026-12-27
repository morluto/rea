import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";

it.each(["FW", "CW", "ZW"])(
  "reports a SWF signature cut before its last byte as truncated (%s)",
  async (prefix) => {
    const bytes = Buffer.from(prefix, "latin1");
    expect(classifyArtifactBytesAtPath("movie.swf", bytes)).toEqual({
      kind: "container",
      format: "swf",
    });
    const root = await createTestTempDirectory("rea-swf-cut-signature-");
    const path = join(root, "movie.swf");
    await writeFile(path, bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "swf" },
    });
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "swf",
        extent: { availableBytes: 2, requiredBytes: 8 },
      },
    });
  },
);

it.each(["F", "C", "Z"])("does not recognize a lone %s as SWF", (lead) => {
  expect(
    classifyArtifactBytesAtPath("movie.swf", Buffer.from(lead)).format,
  ).not.toBe("swf");
});

it("keeps incomplete probes and longer non-signatures out of the format", () => {
  expect(
    classifyArtifactBytesAtPath("movie.swf", Buffer.from("F"), 3).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("movie.swf", Buffer.from("FW"), 3).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("movie.swf", Buffer.from("FWX")).format,
  ).toBe("file");
  expect(
    classifyArtifactBytesAtPath("movie.swf", Buffer.from("CW\u0000")).format,
  ).toBe("file");
});
