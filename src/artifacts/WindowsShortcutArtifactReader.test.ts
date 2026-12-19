import { expect, it } from "vitest";
import { SHELL_LINK_HEADER_BYTES } from "../domain/windows/windowsShortcutHeader.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it("reports a Windows shortcut header cut after its magic as truncated", async () => {
  const header = Buffer.alloc(20);
  header.writeUInt32LE(SHELL_LINK_HEADER_BYTES, 0);
  Buffer.from("0114020000000000c000000000000046", "hex").copy(header, 4);
  const path = await createTestTempFile("rea-shortcut-short-", "short.lnk", header);
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated", format: "windows-shortcut", field: "header",
      offset: 0, extent: { availableBytes: 20, requiredBytes: 76 },
    },
  });
});
