import { describe, expect, it } from "vitest";

import { buildFv } from "../../tests/fixtures/uefiImage.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { admitUefiFlashImage } from "./UefiFormatProbe.js";

describe("UEFI firmware volume truncation", () => {
  it("admits an aligned volume whose declared length exceeds the observed bytes", () => {
    const { buffer } = buildFv({ files: [] });
    const truncated = buffer.subarray(0, 68);
    expect(admitUefiFlashImage(truncated)).toBe(true);
    expect(admitUefiFlashImage(truncated, truncated.length, false)).toBe(false);
    expect(
      admitUefiFlashImage(Buffer.concat([Buffer.alloc(1), truncated])),
    ).toBe(false);
    expect(admitUefiFlashImage(buffer.subarray(0, 60))).toBe(false);
  });

  it("leaves contradictory volume geometry unrecognized", () => {
    const { buffer } = buildFv({ files: [] });
    buffer.writeUInt16LE(8192, 48);
    expect(admitUefiFlashImage(buffer.subarray(0, 68))).toBe(false);
  });

  it("reports the truncated first volume through artifact inventory", async () => {
    const { buffer } = buildFv({ files: [] });
    const path = await createTestTempFile(
      "rea-uefi-",
      "truncated.fd",
      buffer.subarray(0, 68),
    );
    const inventory = await inventoryArtifact(path);
    expect(inventory.manifest.root_format).toBe("uefi");
    expect(inventory.coverage).toEqual({
      scope: "container-entries",
      status: "unknown",
    });
    expect(inventory.limitations).toEqual([
      'Artifact traversal omitted unsupported at "firmware-volume-0x0".',
      "Firmware volume at 0x0 is truncated: declared 4096 bytes, observed 68.",
    ]);
  });
});
