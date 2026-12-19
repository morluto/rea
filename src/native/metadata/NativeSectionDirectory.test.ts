import { expect, it } from "vitest";
import { pe } from "../../domain/binaryTarget.fixture.js";
import { elfHardeningFixture } from "../hardening/BinaryHardening.fixture.js";
import { elfUnwindSectionlessFixture } from "../elf/ElfUnwindTables.fixture.js";
import { elfSectionTableFixture } from "../elf/ElfSectionTable.fixture.js";
import { compressedElfNoteSectionFixture } from "../elf/ElfNotes.fixture.js";
import {
  ELF_PT_GNU_EH_FRAME,
  ELF_PT_GNU_RELRO,
  ELF_PT_GNU_STACK,
  ELF_PT_INTERP,
  readElfDirectoryFromBuffer,
  readPeSectionDirectory,
} from "../../domain/native/nativeSectionDirectory.js";

const readDirectory = (bytes: Buffer) => {
  const reader = readPeSectionDirectory(bytes.length);
  let next = reader.next();
  while (!next.done) {
    const { offset, size } = next.value;
    next = reader.next(bytes.subarray(offset, offset + size));
  }
  return next.value;
};

it("classifies a confirmed overlapping PE directory as an unsupported layout", () => {
  expect(() => readDirectory(pe(0x014c, 4))).toThrow(
    expect.objectContaining({
      kind: "unsupported",
      message: expect.stringContaining("overlapping PE header"),
    }),
  );
});

it.each([0x014c, 0x8664])(
  "reads a nonoverlapping PE directory for machine %s",
  (machine) => {
    const bytes = pe(machine);
    const coff = bytes.readUInt32LE(0x3c) + 4;
    bytes.writeUInt32LE(0xfedcba98, coff + 8);
    bytes.writeUInt32LE(0x76543210, coff + 12);
    expect(readDirectory(bytes)).toMatchObject({
      format: "pe",
      pe_symbol_table: { offset: 0xfedcba98, count: 0x76543210 },
      machine,
      bits: machine === 0x014c ? 32 : 64,
      sections: [],
    });
  },
);

it("reports the declared optional-header extent when the PE directory ends early", () => {
  const offset = 64 + 24;
  const availableBytes = 200;
  const bytes = pe(0x8664).subarray(0, offset + availableBytes);
  expect(() => readDirectory(bytes)).toThrow(
    expect.objectContaining({
      failure: expect.objectContaining({
        format: "pe",
        kind: "truncated",
        field: "pe.optional-header",
        offset,
        extent: { availableBytes, requiredBytes: 240 },
      }),
    }),
  );
});

it("does not classify an unconfirmed pointer overlapping DOS data as a PE layout", () => {
  const bytes = pe(0x014c);
  bytes.writeUInt32LE(4, 60);
  expect(() => readDirectory(bytes)).toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it("admits PT_INTERP, PT_GNU_STACK and PT_GNU_RELRO program headers", () => {
  const directory = readElfDirectoryFromBuffer(
    elfHardeningFixture({ interp: true, gnuRelro: true }),
    "elf-directory",
  );
  expect(directory.elf_type).toBe(3);
  expect(directory.programs.map((program) => program.type)).toEqual(
    expect.arrayContaining([
      1,
      2,
      ELF_PT_INTERP,
      ELF_PT_GNU_STACK,
      ELF_PT_GNU_RELRO,
    ]),
  );
});

it("retains PT_GNU_EH_FRAME with its file and address span", () => {
  const bytes = elfUnwindSectionlessFixture();
  const directory = readElfDirectoryFromBuffer(bytes, "elf-directory");
  expect(directory.programs.map((program) => program.type)).toEqual([
    1,
    ELF_PT_GNU_EH_FRAME,
  ]);
  expect(directory.programs[1]).toMatchObject({
    type: ELF_PT_GNU_EH_FRAME,
    header_offset: 64 + 56,
    file_offset: bytes.readBigUInt64LE(64 + 56 + 8),
    virtual_address: bytes.readBigUInt64LE(64 + 56 + 16),
    file_size: bytes.readBigUInt64LE(64 + 56 + 32),
  });
});

it("preserves Latin-1 suffix names, empty names, and their logical scan budget", () => {
  const name = ".café".repeat(64);
  const bytes = elfSectionTableFixture(
    Array.from({ length: 4 }, () => ({
      name,
      type: 1,
      body: Buffer.alloc(1),
    })),
    { bits: 64, little: true, type: 3, machine: 62 },
  );
  const firstName = bytes.readUInt32LE(128);
  bytes.writeUInt32LE(firstName + 220, 192);
  bytes.writeUInt32LE(firstName + 20, 256);
  bytes.writeUInt32LE(firstName + name.length, 320);
  const result = readElfDirectoryFromBuffer(bytes, "elf-directory");
  expect(
    result.sections
      .slice(1, 5)
      .map(({ name, name_state }) => [name, name_state]),
  ).toEqual([
    [name, "known"],
    [name.slice(220), "known"],
    [name.slice(20), "known"],
    ["", "known"],
  ]);
  expect(() =>
    readElfDirectoryFromBuffer(bytes, "elf-directory", { structureBytes: 512 }),
  ).toThrow(/Decoded ELF section names/u);
});

it("retains a confirmed overlapping PE when the COFF record extends past EOF", () => {
  const bytes = Buffer.alloc(64);
  bytes.write("MZ", 0, "ascii");
  bytes.write("PE\0\0", 44, "ascii");
  bytes.writeUInt32LE(44, 60);
  expect(() => readDirectory(bytes)).toThrow(
    expect.objectContaining({
      kind: "unsupported",
      message: expect.stringContaining("overlapping PE header"),
    }),
  );
});

it.each([
  [32, true],
  [32, false],
  [64, true],
  [64, false],
] as const)(
  "retains ELF%i little=%s compression independently of stored section coverage",
  (bits, little) => {
    const bytes = compressedElfNoteSectionFixture(bits, little);
    const initial = readElfDirectoryFromBuffer(bytes, "elf-directory")
      .sections[1]!;
    expect(initial).toMatchObject({ compressed: true, file_backed: true });
    expect(
      readElfDirectoryFromBuffer(bytes, "elf-directory").sections[2],
    ).toMatchObject({
      compressed: false,
      file_backed: true,
    });
    const sizeAt = initial.header_offset + (bits === 64 ? 32 : 20);
    if (bits === 64) {
      if (little) bytes.writeBigUInt64LE(BigInt(bytes.length), sizeAt);
      else bytes.writeBigUInt64BE(BigInt(bytes.length), sizeAt);
    } else if (little) bytes.writeUInt32LE(bytes.length, sizeAt);
    else bytes.writeUInt32BE(bytes.length, sizeAt);
    expect(
      readElfDirectoryFromBuffer(bytes, "elf-directory").sections[1],
    ).toMatchObject({
      compressed: true,
      file_backed: false,
      offset: initial.offset,
      size: BigInt(bytes.length),
    });
  },
);
