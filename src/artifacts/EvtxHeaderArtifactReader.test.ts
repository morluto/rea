import { expect, it } from "vitest";
import { EVTX_FILE_HEADER_BYTES } from "../domain/evtxArchive/evtxArchiveFormat.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it("rejects an EVTX file ending at its signature as a truncated header", async () => {
  const path = await createTestTempFile(
    "rea-evtx-header-cut-",
    "cut.evtx",
    Buffer.from("ElfFile\0", "latin1"),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "evtx",
      field: "header",
      offset: 0,
      extent: { availableBytes: 8, requiredBytes: EVTX_FILE_HEADER_BYTES },
    },
  });
});

it("keeps a complete EVTX file header at root coverage", async () => {
  const path = await createTestTempFile(
    "rea-evtx-header-full-",
    "complete.evtx",
    Buffer.concat([
      Buffer.from("ElfFile\0", "latin1"),
      Buffer.alloc(EVTX_FILE_HEADER_BYTES - 8),
    ]),
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("evtx");
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
});
