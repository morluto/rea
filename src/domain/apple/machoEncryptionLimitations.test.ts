import { describe, expect, it } from "vitest";

import {
  ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
  encryptedUniversalMacho,
} from "./machoEncryption.fixture.js";
import { machoTargetEncryptionLimitations } from "./machoEncryptionLimitations.js";

const limitations = (
  image: Buffer,
  sliceOffset: number,
  mapping: Parameters<typeof machoTargetEncryptionLimitations>[3],
) =>
  machoTargetEncryptionLimitations(
    async (position, length) => image.subarray(position, position + length),
    image.byteLength,
    sliceOffset,
    mapping,
  );

describe("encryption limitations of a selected universal slice", () => {
  it("names container file offsets and the slice's declared VM addresses", async () => {
    const notes = await limitations(
      encryptedUniversalMacho(1),
      ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
      { kind: "declared" },
    );
    expect(notes).toEqual([
      expect.stringContaining(
        "Bytes 32768-49152 (input file offsets, end exclusive) of the slice at offset 16384 are ciphertext (cryptid 1), at VM addresses 0x100004000-0x100008000",
      ),
    ]);
  });

  it("leaves a program's addresses unknown when its mapping is not established", async () => {
    const notes = await limitations(
      encryptedUniversalMacho(1),
      ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
      { kind: "unknown", reason: "The fixture program may be rebased" },
    );
    expect(notes.join("\n")).not.toContain("0x100004000");
    expect(notes).toContain(
      "The fixture program may be rebased; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("keeps encryption unknown when no slice starts at the selected offset", async () => {
    const notes = await limitations(encryptedUniversalMacho(1), 0x1000, {
      kind: "declared",
    });
    expect(notes).toEqual([
      "Encryption status of the analyzed Mach-O slice is unknown: no slice starts at offset 4096. Results may be derived from ciphertext.",
    ]);
  });
});
