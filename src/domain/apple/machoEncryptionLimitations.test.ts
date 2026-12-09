import { describe, expect, it } from "vitest";

import {
  ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
  encryptedMacho,
  encryptedUniversalMacho,
} from "./machoEncryption.fixture.js";
import {
  machoProgramKeepsDeclaredAddresses,
  machoTargetEncryptionLimitations,
} from "./machoEncryptionLimitations.js";
import { readMachoEncryption } from "./machoEncryptionReader.js";
import type { BinaryTarget } from "../binaryTargetTypes.js";

const limitations = (
  image: Buffer,
  sliceOffset: number,
  program: Parameters<typeof machoTargetEncryptionLimitations>[3],
) =>
  machoTargetEncryptionLimitations(
    async (position, length) => image.subarray(position, position + length),
    image.byteLength,
    sliceOffset,
    program,
  );

describe("encryption limitations of a selected universal slice", () => {
  it("names container file offsets and declared VM addresses for REA's thin image of the slice", async () => {
    const notes = await limitations(
      encryptedUniversalMacho(1),
      ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
      { kind: "rea-thin-image" },
    );
    expect(notes).toEqual([
      expect.stringContaining(
        "Bytes 32768-49152 (input file offsets, end exclusive) of the slice at offset 16384 are ciphertext (cryptid 1), at VM addresses 0x100004000-0x100008000",
      ),
    ]);
  });

  it("leaves addresses unknown when the engine selected the slice from the container", async () => {
    const notes = await limitations(
      encryptedUniversalMacho(1),
      ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
      { kind: "rea-universal-container", engine: "Fixture" },
    );
    expect(notes.join("\n")).not.toContain("0x100004000");
    expect(notes).toContain(
      "Fixture loaded the universal container and selected this slice itself; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("leaves a program's addresses unknown when REA did not create it", async () => {
    const notes = await limitations(
      encryptedUniversalMacho(1),
      ENCRYPTED_UNIVERSAL_SLICE_OFFSET,
      { kind: "other-program", reason: "The fixture program may be rebased" },
    );
    expect(notes.join("\n")).not.toContain("0x100004000");
    expect(notes).toContain(
      "The fixture program may be rebased; whether its program memory still holds this ciphertext, and at which addresses, is unknown.",
    );
  });

  it("keeps encryption unknown when no slice starts at the selected offset", async () => {
    const notes = await limitations(encryptedUniversalMacho(1), 0x1000, {
      kind: "rea-thin-image",
    });
    expect(notes).toEqual([
      "Encryption status of the analyzed Mach-O slice is unknown: no slice starts at offset 4096. Results may be derived from ciphertext.",
    ]);
  });
});

describe("programs that keep a Mach-O slice's declared addresses", () => {
  const thin: BinaryTarget = {
    path: "/tmp/App",
    sha256: "a".repeat(64),
    kind: "executable",
    format: "mach-o",
    architecture: "arm64",
    availableArchitectures: ["arm64"],
  };

  it("holds only for REA's thin image of a Mach-O slice", () => {
    expect(
      machoProgramKeepsDeclaredAddresses(thin, { kind: "rea-thin-image" }),
    ).toBe(true);
    expect(
      machoProgramKeepsDeclaredAddresses(thin, {
        kind: "rea-universal-container",
        engine: "Engine",
      }),
    ).toBe(false);
    expect(
      machoProgramKeepsDeclaredAddresses(thin, {
        kind: "other-program",
        reason: "caller project",
      }),
    ).toBe(false);
  });

  it("makes no claim for a target that has no Mach-O slice", () => {
    expect(
      machoProgramKeepsDeclaredAddresses(
        {
          path: "/tmp/app",
          sha256: "a".repeat(64),
          kind: "executable",
          format: "elf",
          architecture: "x86_64",
          availableArchitectures: ["x86_64"],
        },
        { kind: "rea-thin-image" },
      ),
    ).toBe(false);
  });
});

/**
 * A thin arm64 executable whose __TEXT segment, mapping file 0x0-0x80000 at
 * VM 0x100000000, declares `sections` empty sections, and whose
 * LC_ENCRYPTION_INFO_64 marks file 0x70000-0x74000 as ciphertext.
 */
const manySectionMacho = (sections: number): Buffer => {
  const image = Buffer.alloc(0x80000);
  const segmentSize = 72 + 80 * sections;
  image.writeUInt32LE(0xfeedfacf, 0);
  image.writeUInt32LE(0x0100000c, 4);
  image.writeUInt32LE(2, 12);
  image.writeUInt32LE(2, 16);
  image.writeUInt32LE(segmentSize + 24, 20);
  const segment = 32;
  image.writeUInt32LE(0x19, segment);
  image.writeUInt32LE(segmentSize, segment + 4);
  image.write("__TEXT", segment + 8, "latin1");
  image.writeBigUInt64LE(0x100000000n, segment + 24);
  image.writeBigUInt64LE(0x80000n, segment + 32);
  image.writeBigUInt64LE(0n, segment + 40);
  image.writeBigUInt64LE(0x80000n, segment + 48);
  image.writeUInt32LE(sections, segment + 64);
  for (let index = 0; index < sections; index += 1) {
    const section = segment + 72 + index * 80;
    image.write(`__s${String(index)}`, section, "latin1");
    image.write("__TEXT", section + 16, "latin1");
    image.writeBigUInt64LE(0x100000000n, section + 32);
  }
  const encryption = segment + segmentSize;
  image.writeUInt32LE(0x2c, encryption);
  image.writeUInt32LE(24, encryption + 4);
  image.writeUInt32LE(0x70000, encryption + 8);
  image.writeUInt32LE(0x4000, encryption + 12);
  image.writeUInt32LE(1, encryption + 16);
  return image;
};

it("maps ciphertext to VM addresses however many section records the admitted load commands declare", async () => {
  const notes = await limitations(manySectionMacho(5000), 0, {
    kind: "rea-thin-image",
  });
  expect(notes).toEqual([
    expect.stringContaining(
      "Bytes 458752-475136 (input file offsets, end exclusive) of the slice at offset 0 are ciphertext (cryptid 1), at VM addresses 0x100070000-0x100074000",
    ),
  ]);
});

/** A FAT file whose plaintext arm64 slice is at 0x4000 and encrypted x86_64 slice at 0xc000. */
const plaintextBesideEncryptedSlice = (): Buffer => {
  const arm64 = encryptedMacho(0);
  const x86 = encryptedMacho(1);
  x86.writeUInt32LE(0x01000007, 4);
  x86.writeUInt32LE(3, 8);
  const image = Buffer.alloc(0xc000 + x86.length);
  image.writeUInt32BE(0xcafebabe, 0);
  image.writeUInt32BE(2, 4);
  for (const [index, [cpu, subtype, offset, slice]] of [
    [0x0100000c, 0, 0x4000, arm64],
    [0x01000007, 3, 0xc000, x86],
  ].entries() as IterableIterator<[number, [number, number, number, Buffer]]>) {
    const entry = 8 + index * 20;
    image.writeUInt32BE(cpu, entry);
    image.writeUInt32BE(subtype, entry + 4);
    image.writeUInt32BE(offset, entry + 8);
    image.writeUInt32BE(slice.length, entry + 12);
    image.writeUInt32BE(14, entry + 16);
    slice.copy(image, offset);
  }
  return image;
};

describe("a universal file whose loaded slice is not established", () => {
  it("keeps encryption unknown when another slice is encrypted", async () => {
    const notes = await limitations(plaintextBesideEncryptedSlice(), 0x4000, {
      kind: "rea-universal-container",
      engine: "Fixture",
    });
    expect(notes).toEqual([
      "Encryption status of the analyzed Mach-O slice is unknown: Fixture loaded the universal container and selected a slice itself, and REA has not established which slice its program holds; the slice at offset 49152 is encrypted. Results may be derived from ciphertext.",
    ]);
  });

  it("keeps the selected encrypted slice's range as a file fact without claiming the engine loaded it", async () => {
    const notes = await limitations(plaintextBesideEncryptedSlice(), 0xc000, {
      kind: "rea-universal-container",
      engine: "Fixture",
    });
    expect(notes).toEqual([
      expect.stringContaining(
        "Bytes 65536-81920 (input file offsets, end exclusive) of the slice at offset 49152 are ciphertext (cryptid 1);",
      ),
      "Encryption status of the analyzed Mach-O slice is unknown: Fixture loaded the universal container and selected a slice itself, and REA has not established which slice its program holds; the slice at offset 49152 is encrypted. Results may be derived from ciphertext.",
    ]);
    expect(notes.join("\n")).not.toContain("selected this slice itself");
  });

  it("states no limitation for REA's thin image of a plaintext slice", async () => {
    expect(
      await limitations(plaintextBesideEncryptedSlice(), 0x4000, {
        kind: "rea-thin-image-unverified-base",
        engine: "Fixture",
      }),
    ).toEqual([]);
  });
});

it("maps only the selected slice's ciphertext range and reads the others for their status", async () => {
  const image = plaintextBesideEncryptedSlice();
  const facts = await readMachoEncryption(
    async (position, length) => image.subarray(position, position + length),
    image.byteLength,
    Number.POSITIVE_INFINITY,
    0x4000,
  );
  if (facts.status !== "parsed") throw new Error("Expected parsed slices");
  expect(
    facts.slices.map(({ container_file_offset, status, range }) => ({
      container_file_offset,
      status,
      mapping: range?.mapping.status,
    })),
  ).toEqual([
    {
      container_file_offset: 0x4000,
      status: "not-encrypted",
      mapping: "mapped",
    },
    { container_file_offset: 0xc000, status: "encrypted", mapping: "unknown" },
  ]);
  expect(facts.slices[1]?.range?.mapping).toEqual({
    status: "unknown",
    reason: "range mapping was not requested for this slice",
  });
});
