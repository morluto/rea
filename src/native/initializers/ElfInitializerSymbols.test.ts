import { expect, it } from "vitest";
import {
  EXTENDED_CTOR_SECTION,
  extendedSymbolInitializers,
} from "./ExtendedSymbolInitializers.fixture.js";
import { readNativeInitializers } from "./NativeInitializersProvider.js";
import { riscvInitializers } from "./RiscvInitializers.fixture.js";

const WIDTHS = [32, 64] as const;
const read = (bytes: Buffer) =>
  readNativeInitializers(
    bytes,
    { path: "/artifacts/image", sha256: "a".repeat(64), bytes: bytes.length },
    { path: "/artifacts/image", offset: 0, limit: 64 },
  );

it.each(WIDTHS)(
  "resolves RV%i constructors from addends, symbols and packed relocations",
  async (bits) => {
    const report = await read(riscvInitializers(bits));
    expect(report).toMatchObject({
      status: "parsed",
      architecture: "riscv",
      bits,
      coverage: {
        status: "complete",
        examined_entries: 4,
        returned_entries: 4,
      },
    });
    expect(
      report.entries.map((entry) => [
        entry.kind,
        entry.value_va,
        entry.resolution,
        entry.symbol?.name,
      ]),
    ).toEqual([
      ["init_array", "0x100", "relative_addend", "local_ctor"],
      ["init_array", "0x100", "symbol_addend", "local_ctor"],
      ["init_array", null, "unresolved_import", "external_ctor"],
      ["fini_array", "0x100", "relr", "local_ctor"],
    ]);
  },
);

it.each([
  [32, 0x7f],
  [32, 2],
  [64, 0x7f],
  [64, 1],
] as const)(
  "leaves an RV%i slot unresolved under relocation kind %i",
  async (bits, kind) => {
    const bytes = riscvInitializers(bits);
    if (bits === 64) bytes.writeBigUInt64LE(BigInt(kind), 0x408);
    else bytes.writeUInt32LE(kind, 0x404);
    const report = await read(bytes);
    expect(report.status).toBe("incomplete");
    expect(report.entries[0]).toMatchObject({
      value_va: null,
      resolution: "unresolved",
    });
  },
);

const localConstructor = {
  value_file_offset: 0x110,
  section: { name: ".text.local_ctor" },
  symbol: { name: "local_ctor" },
};

it.each(WIDTHS)(
  "places an ELF%i constructor in a section past the ordinary index range",
  async (bits) => {
    const report = await read(extendedSymbolInitializers(bits));
    expect(report).toMatchObject({
      status: "parsed",
      bits,
      coverage: { status: "complete", returned_entries: 2 },
      entries: [
        {
          value_va: "0x0",
          value_file_offset: 0x100,
          section: { name: ".text.high_ctor" },
          symbol: { name: "high_ctor" },
          resolution: "symbol_addend",
        },
        localConstructor,
      ],
    });
  },
);

it.each(
  WIDTHS.flatMap((bits) =>
    (["missing", "duplicate", "truncated", "outside"] as const).map(
      (shape) => [bits, shape] as const,
    ),
  ),
)(
  "loses only the extended ELF%i constructor when its index table is %s",
  async (bits, shape) => {
    const bytes = extendedSymbolInitializers(bits);
    const headerSize = bits === 64 ? 64 : 40;
    const header = 0x1000 + 6 * headerSize;
    if (shape === "missing") bytes.writeUInt32LE(0, header + 4);
    else if (shape === "duplicate")
      bytes.copy(bytes, 0x1000 + 8 * headerSize, header, header + headerSize);
    else if (shape === "outside")
      bytes.writeUInt32LE(EXTENDED_CTOR_SECTION + 1, 0x384);
    else if (bits === 64) bytes.writeBigUInt64LE(4n, header + 32);
    else bytes.writeUInt32LE(4, header + 20);
    expect(await read(bytes)).toMatchObject({
      status: "incomplete",
      entries: [
        {
          value_va: null,
          value_file_offset: null,
          section: null,
          resolution: "unresolved",
        },
        localConstructor,
      ],
    });
  },
);

it.each(
  WIDTHS.flatMap((bits) => [
    [bits, "absolute", 0xfff1, "0x0", "symbol_addend"] as const,
    [bits, "common", 0xfff2, null, "unresolved"] as const,
  ]),
)(
  "does not place an ELF%i %s symbol in a section",
  async (bits, _kind, index, value_va, resolution) => {
    const bytes = extendedSymbolInitializers(bits);
    bytes.writeUInt16LE(index, bits === 64 ? 0x300 + 24 + 6 : 0x300 + 16 + 14);
    const report = await read(bytes);
    expect(report.entries).toMatchObject([
      { value_va, value_file_offset: null, section: null, resolution },
      { value_file_offset: 0x110 },
    ]);
  },
);
