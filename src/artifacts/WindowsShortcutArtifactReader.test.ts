import { expect, it } from "vitest";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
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

it.each(Array.from({ length: 18 }, (_, index) => index + 2))(
  "reports a Windows shortcut cut to %i signature bytes as truncated",
  async (length) => {
    const path = await createTestTempFile(
      "rea-shortcut-cut-signature-",
      "cut.lnk",
      shortcutHeader(20).subarray(0, length),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "windows-shortcut",
        detail: `ShellLinkHeader needs 76 bytes; the file holds ${String(length)}`,
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 76 },
      },
    });
  },
);

it("keeps short files that leave the shortcut signature unrecognized", async () => {
  const wrongClsid = shortcutHeader(20);
  wrongClsid.writeUInt8(wrongClsid.readUInt8(19) ^ 0xff, 19);
  for (const bytes of [wrongClsid, Buffer.from([0x4c, 0, 0, 1])]) {
    const path = await createTestTempFile(
      "rea-shortcut-near-signature-",
      "near.lnk",
      bytes,
    );
    const result = await inventoryArtifact(path);
    expect(result.manifest.root_format).toBe("file");
  }
});

it.each(Array.from({ length: 19 }, (_, index) => index + 1))(
  "keeps a %i-byte shortcut signature prefix of a larger file out of the format",
  (length) => {
    expect(
      recognizeArtifactFormat({
        prefix: shortcutHeader(20).subarray(0, length),
        fileSize: 64,
        espFlashLayout: false,
      }),
    ).toBeUndefined();
  },
);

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
