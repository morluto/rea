import { open, readFile, type FileHandle } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import type { XtensaAbiDeclaration } from "../../../src/domain/binaryTargetTypes.js";
import type { ElfDeclarationRead } from "../../../src/domain/elfDeclaredRanges.js";
import { readXtensaElfDeclarations } from "../../../src/domain/xtensaElfDeclarations.js";
import {
  ghidraXtensaProfileParameters,
  ghidraXtensaUnsupportedReason,
  isGhidraXtensaCall0Target,
} from "../../../src/ghidra/GhidraXtensaProfile.js";
import {
  elfNote,
  elfNoteFixture,
} from "../../../src/native/elf/ElfNotes.fixture.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const NOTE_SECTION = 52 + 40;
const NAMES_SECTION = 52 + 2 * 40;

const descriptor = (abi: string, literals: string): Buffer => {
  const text = Buffer.from(
    `USE_ABSOLUTE_LITERALS=${literals}\nABI=${abi}\n\0`,
    "latin1",
  );
  return Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4)]);
};

const xtensaElf = (
  options: {
    readonly abi?: string;
    readonly literals?: string;
    readonly little?: boolean;
    readonly ownership?: "section" | "program";
    readonly sectionName?: string;
    readonly notes?: Buffer;
  } = {},
): Buffer => {
  const little = options.little ?? true;
  const bytes = elfNoteFixture({
    bits: 32,
    little,
    machine: 94,
    type: 2,
    alignment: 1,
    ownership: options.ownership ?? "section",
    sectionName: options.sectionName ?? ".xtensa.info",
    notes:
      options.notes ??
      elfNote(
        "Xtensa_Info",
        1,
        descriptor(options.abi ?? "0", options.literals ?? "0"),
        little,
      ),
  });
  if (little) bytes.writeUInt32LE(0x300, 36);
  else bytes.writeUInt32BE(0x300, 36);
  return bytes;
};

const writeFixture = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-xtensa-abi-test-", "firmware.elf", bytes);

const resolveFixture = async (bytes: Buffer) => {
  const path = await writeFixture(bytes);
  const result = await parseBinaryTarget(path);
  if (!result.ok) throw result.error;
  if (
    result.value.kind !== "executable" ||
    result.value.architecture !== "xtensa"
  )
    throw new Error("Expected a resolved Xtensa executable");
  expect((await readFile(path)).equals(bytes)).toBe(true);
  return result.value;
};

type XtensaTarget = Awaited<ReturnType<typeof resolveFixture>>;

const drive = <T>(
  steps: Generator<ElfDeclarationRead, T, Buffer>,
  bytes: Buffer,
): { readonly value: T; readonly largest: number } => {
  let largest = 0;
  let next = steps.next();
  while (!next.done) {
    const { offset, size } = next.value;
    largest = Math.max(largest, size);
    next = steps.next(bytes.subarray(offset, offset + size));
  }
  return { value: next.value, largest };
};

const movedTables = (base: Buffer): Buffer => {
  const count = 60_000;
  const table = Buffer.alloc(count * 40);
  base.copy(table, 0, 52, 52 + 3 * 40);
  const section = (header: number, field: number) =>
    base.readUInt32LE(header + field);
  const names = Buffer.concat([
    base.subarray(
      section(NAMES_SECTION, 16),
      section(NAMES_SECTION, 16) + section(NAMES_SECTION, 20),
    ),
    Buffer.alloc(100_000),
  ]);
  const note = base.subarray(
    section(NOTE_SECTION, 16),
    section(NOTE_SECTION, 16) + section(NOTE_SECTION, 20),
  );
  const namesOffset = base.length + table.length;
  table.writeUInt32LE(namesOffset, 2 * 40 + 16);
  table.writeUInt32LE(names.length, 2 * 40 + 20);
  table.writeUInt32LE(namesOffset + names.length, 40 + 16);
  const bytes = Buffer.concat([base, table, names, note]);
  bytes.writeUInt32LE(base.length, 32);
  bytes.writeUInt16LE(count, 48);
  return bytes;
};

const expectRefusalWithReaderReason = (target: XtensaTarget): void => {
  const { abi } = target.xtensa;
  if (abi?.status !== "unavailable")
    throw new Error("Expected an unreadable ABI declaration");
  expect(ghidraXtensaUnsupportedReason(target)).toContain(abi.reason);
};

const resolvedAbi = async (bytes: Buffer): Promise<XtensaAbiDeclaration> => {
  const abi = (await resolveFixture(bytes)).xtensa.abi;
  if (abi === undefined) throw new Error("Expected an inspected ABI");
  return abi;
};

describe("Xtensa ELF target resolution", () => {
  it("records the windowed declaration and admits the Ghidra lane", async () => {
    const target = await resolveFixture(xtensaElf());
    expect(target).toMatchObject({
      format: "elf",
      availableArchitectures: ["xtensa"],
      xtensa: {
        elfClass: 32,
        byteOrder: "little",
        type: 2,
        flags: 0x300,
        abi: { status: "declared", abi: "windowed" },
        literals: { status: "declared", literals: "pc-relative" },
      },
    });
    expect(ghidraXtensaUnsupportedReason(target)).toBeNull();
  });

  it("records absolute literals and refuses the PC-relative Ghidra lane", async () => {
    const target = await resolveFixture(xtensaElf({ literals: "1" }));
    expect(target.xtensa).toMatchObject({
      abi: { status: "declared", abi: "windowed" },
      literals: { status: "declared", literals: "absolute" },
    });
    expect(ghidraXtensaUnsupportedReason(target)).toContain(
      "USE_ABSOLUTE_LITERALS=1",
    );
  });

  it("records call0 and admits the Ghidra call0 prototype lane", async () => {
    const target = await resolveFixture(xtensaElf({ abi: "1" }));
    expect(target.xtensa.abi).toEqual({ status: "declared", abi: "call0" });
    expect(ghidraXtensaUnsupportedReason(target)).toBeNull();
    expect(isGhidraXtensaCall0Target(target)).toBe(true);
    expect(ghidraXtensaProfileParameters(target)).toEqual({
      xtensa_hardware_loops: "loop-back-v1",
      xtensa_instruction_rules: "convert-v1",
      xtensa_calling_convention: "call0-prototype-v1",
    });
    const windowed = await resolveFixture(xtensaElf());
    expect(isGhidraXtensaCall0Target(windowed)).toBe(false);
    expect(ghidraXtensaProfileParameters(windowed)).toEqual({
      xtensa_hardware_loops: "loop-back-v1",
      xtensa_instruction_rules: "convert-v1",
    });
  });

  it("reads big-endian note words and keeps the header-selected admission", async () => {
    const target = await resolveFixture(xtensaElf({ little: false }));
    expect(target.xtensa).toMatchObject({
      byteOrder: "big",
      abi: { status: "declared", abi: "windowed" },
      literals: { status: "declared", literals: "pc-relative" },
    });
    expect(ghidraXtensaUnsupportedReason(target)).toBeNull();
  });

  it("keeps an undefined ABI value as written", async () => {
    expect(await resolvedAbi(xtensaElf({ abi: "7" }))).toEqual({
      status: "unrecognized",
      value: "7",
    });
  });

  it("reads a large section table and name table in bounded requests", async () => {
    const base = xtensaElf();
    const bytes = movedTables(base);
    const read = (fixture: Buffer) =>
      drive(
        readXtensaElfDeclarations(fixture.subarray(0, 52), fixture.length),
        fixture,
      );
    const [moved, original] = [read(bytes), read(base)];
    expect(moved.value).toEqual(original.value);
    expect(moved.value.abi).toMatchObject({ status: "declared" });
    expect(moved.largest).toBeLessThanOrEqual(64 * 1024);
    expect((await resolveFixture(bytes)).xtensa).toMatchObject(original.value);
  });
});

describe("Xtensa .xtensa.info inspection without a declaration", () => {
  it("reports an examined image without .xtensa.info as absent", async () => {
    const target = await resolveFixture(
      xtensaElf({
        sectionName: ".note.gnu.build-id",
        notes: elfNote("GNU", 3, Buffer.alloc(20)),
      }),
    );
    expect(target.xtensa).toMatchObject({
      abi: { status: "absent" },
      literals: { status: "absent" },
    });
  });

  it.each([
    [
      "no section header table",
      xtensaElf({ ownership: "program" }),
      "no section header table",
    ],
    [
      "a non-note .xtensa.info",
      (() => {
        const bytes = xtensaElf();
        bytes.writeUInt32LE(1, NOTE_SECTION + 4);
        return bytes;
      })(),
      "not an SHT_NOTE section",
    ],
    [
      "a compressed .xtensa.info",
      (() => {
        const bytes = xtensaElf();
        bytes.writeUInt32LE(0x800, NOTE_SECTION + 8);
        return bytes;
      })(),
      ".xtensa.info is compressed",
    ],
    [
      "an unreadable section name",
      (() => {
        const bytes = xtensaElf();
        bytes.writeUInt32LE(
          bytes.readUInt32LE(NAMES_SECTION + 20),
          NOTE_SECTION,
        );
        return bytes;
      })(),
      "name offset is outside its string table",
    ],
    [
      "a visible .xtensa.info beside another unreadable section name",
      (() => {
        const bytes = xtensaElf();
        bytes.writeUInt32LE(
          bytes.readUInt32LE(NAMES_SECTION + 20),
          NAMES_SECTION,
        );
        return bytes;
      })(),
      "name offset is outside its string table",
    ],
    [
      "a section-name table that is not a string table",
      (() => {
        const bytes = xtensaElf();
        bytes.writeUInt32LE(1, NAMES_SECTION + 4);
        return bytes;
      })(),
      "not a string table",
    ],
  ])(
    "leaves the declarations unknown for %s",
    async (_label, bytes, reason) => {
      const target = await resolveFixture(bytes);
      expect(target.xtensa.abi).toMatchObject({
        status: "unavailable",
        reason: expect.stringContaining(reason),
      });
      expect(target.xtensa.literals).toEqual(target.xtensa.abi);
      expect(target.xtensa.abi).not.toHaveProperty("limit");
      expectRefusalWithReaderReason(target);
    },
  );

  it("names the fixed section-name budget when names cannot be scanned within it", async () => {
    const base = xtensaElf();
    const names = Buffer.alloc(65536, 0x41);
    const count = 300;
    const table = Buffer.alloc(count * 40);
    base.copy(table, 0, 52, 52 + 3 * 40);
    for (let index = 0; index < count; index += 1)
      table.writeUInt32LE(0, index * 40);
    table.writeUInt32LE(base.length, 2 * 40 + 16);
    table.writeUInt32LE(names.length, 2 * 40 + 20);
    const bytes = Buffer.concat([base, names, table]);
    bytes.writeUInt32LE(base.length + names.length, 32);
    bytes.writeUInt16LE(count, 48);
    const target = await resolveFixture(bytes);
    expect(target.xtensa.abi).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("16777216-byte structural budget"),
    });
    expect(target.xtensa.abi).toMatchObject({
      reason: expect.stringContaining("no runtime override"),
    });
    expectRefusalWithReaderReason(target);
  });

  it("reports the fixed .xtensa.info bound as structured limit facts", async () => {
    const target = await resolveFixture(
      xtensaElf({ notes: elfNote("Xtensa_Info", 1, Buffer.alloc(5000)) }),
    );
    expect(target.xtensa.abi).toMatchObject({
      status: "unavailable",
      limit: {
        boundary: "xtensa_info",
        maximum_bytes: 4096,
        declared_bytes: 5024,
        runtime_override: false,
      },
    });
    expect(target.xtensa.literals).toEqual(target.xtensa.abi);
    expectRefusalWithReaderReason(target);
  });

  it("propagates cancellation during .xtensa.info inspection instead of reporting unknown declarations", async () => {
    const bytes = movedTables(xtensaElf());
    const path = await writeFixture(bytes);
    const sample = await open(path, "r");
    const prototype = Object.getPrototypeOf(sample) as Pick<FileHandle, "read">;
    await sample.close();
    const original = prototype.read;
    const note = bytes.readUInt32LE(bytes.readUInt32LE(32) + 40 + 16);
    const controller = new AbortController();
    let reachedNote = false;
    const read = vi.spyOn(prototype, "read").mockImplementation(function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (args[3] === note) {
        reachedNote = true;
        controller.abort();
      }
      return Reflect.apply(original, this, args) as ReturnType<
        FileHandle["read"]
      >;
    });
    try {
      const result = await parseBinaryTarget(path, {
        signal: controller.signal,
      });
      expect(reachedNote).toBe(true);
      if (result.ok) throw new Error("Cancelled target resolution succeeded");
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    } finally {
      read.mockRestore();
    }
  });
});
