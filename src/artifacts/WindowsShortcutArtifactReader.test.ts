import { expect, it } from "vitest";
import { SHELL_LINK_HEADER_BYTES } from "../domain/windows/windowsShortcutHeader.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

const shortcutHeader = (bytes: number) => {
  const header = Buffer.alloc(bytes);
  header.writeUInt32LE(SHELL_LINK_HEADER_BYTES, 0);
  Buffer.from("0114020000000000c000000000000046", "hex").copy(header, 4);
  return header;
};

it("reports a Windows shortcut header cut after its signature as truncated", async () => {
  const path = await createTestTempFile(
    "rea-shortcut-short-",
    "short.lnk",
    shortcutHeader(20),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "windows-shortcut",
      field: "header",
      offset: 0,
      extent: { availableBytes: 20, requiredBytes: 76 },
    },
  });
});

it("keeps complete Windows shortcut headers in the resource inventory", async () => {
  const path = await createTestTempFile(
    "rea-shortcut-full-",
    "complete.lnk",
    shortcutHeader(76),
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("windows-shortcut");
  expect(result.occurrences).toHaveLength(1);
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
  expect(result.limitations).toContain(
    "Inventory covers root bytes only; child container entries were not examined.",
  );
});
