import { expect, it } from "vitest";
import { BAML_HEADER_BYTES } from "../domain/managed/baml.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it("rejects a BAML file ending at its magic as a truncated header", async () => {
  const path = await createTestTempFile(
    "rea-own-baml-header-",
    "cut.baml",
    Buffer.concat([Buffer.of(12, 0, 0, 0), Buffer.from("MSBAML", "utf16le")]),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "baml",
      field: "header",
      offset: 0,
      extent: { availableBytes: 16, requiredBytes: BAML_HEADER_BYTES },
    },
  });
});

it("rejects a LabVIEW file ending at its magic as a truncated header", async () => {
  const path = await createTestTempFile(
    "rea-own-labview-header-",
    "cut.vi",
    Buffer.from("RSRC\r\n", "latin1"),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "labview-rsrc",
      detail: "LabVIEW RSRC header needs 32 bytes; the file holds 6",
      field: "header",
      offset: 0,
      extent: { availableBytes: 6, requiredBytes: 32 },
    },
  });
});

it("keeps complete BAML and LabVIEW headers as complete root inventories", async () => {
  const complete = [
    [
      "baml",
      "complete.baml",
      Buffer.concat([
        Buffer.of(12, 0, 0, 0),
        Buffer.from("MSBAML", "utf16le"),
        Buffer.alloc(BAML_HEADER_BYTES - 16),
      ]),
    ],
    [
      "labview-rsrc",
      "complete.vi",
      Buffer.concat([Buffer.from("RSRC\r\n", "latin1"), Buffer.alloc(26)]),
    ],
  ] as const;
  for (const [format, name, bytes] of complete) {
    const path = await createTestTempFile(
      `rea-own-${format}-complete-`,
      name,
      bytes,
    );
    const result = await inventoryArtifact(path);
    expect(result.manifest.root_format).toBe(format);
    expect(result.coverage).toEqual({ scope: "root", status: "complete" });
  }
});
