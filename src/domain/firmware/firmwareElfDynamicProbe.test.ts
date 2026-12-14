import { describe, expect, it, vi } from "vitest";
import { BinaryReader } from "../binaryContainer.js";
import { FifoQueue } from "../../kernel/FifoQueue.js";
import { scanElfDynamicTables } from "./firmwareElfDynamicProbe.js";
import { scanFirmwareArchitectureCandidates } from "./firmwareArchitectureScanner.js";

type ElfClass = 32 | 64;

interface ImageOptions {
  readonly elfClass: ElfClass;
  readonly little: boolean;
  /** Address of file offset 0. */
  readonly base: bigint;
  /** Name the symbol count with a DT_HASH table instead of the table gap. */
  readonly hash?: boolean;
  /** Bytes of another section, such as .gnu.version, before .dynstr. */
  readonly gap?: number;
  /** More dynamic entries, written before the terminator. */
  readonly extra?: readonly [number, bigint][];
}

/**
 * Build the bytes `objcopy -O binary` keeps from a small PIE: the dynamic
 * symbol and string tables, relocations, code, the dynamic table and a GOT
 * slot that holds the dynamic table's address. `.bss` lies past the end.
 */
const image = ({
  elfClass,
  little,
  base,
  hash = false,
  gap = 0,
  extra = [],
}: ImageOptions) => {
  const wide = elfClass === 64;
  const word = wide ? 8 : 4;
  const symSize = wide ? 24 : 16;
  const relocSize = wide ? 24 : 8;
  const bytes = Buffer.alloc(0x400);
  const put32 = (at: number, value: number) =>
    little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at);
  const put16 = (at: number, value: number) =>
    little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  const putWord = (at: number, value: bigint) => {
    if (wide) {
      if (little) bytes.writeBigUInt64LE(value, at);
      else bytes.writeBigUInt64BE(value, at);
    } else put32(at, Number(value));
  };
  const symtab = 0;
  const names = ["", "_start", "table_g", "_DYNAMIC", "external"];
  const strtab = symtab + names.length * symSize + gap;
  bytes.fill(0x01, strtab - gap, strtab);
  let strsz = 0;
  const nameOffsets = names.map((name) => {
    const at = strsz;
    bytes.write(`${name}\0`, strtab + at, "latin1");
    strsz += name.length + 1;
    return at;
  });
  const hashAt = 0x100;
  const relocAt = 0x140;
  const code = 0x200;
  const dynamic = 0x300;
  const got = 0x3c0;
  const bss = base + 0x1000n;
  const symbols = [
    { name: 1, value: base + BigInt(code), size: 0x20n, info: 0x12, shndx: 6 },
    { name: 2, value: bss, size: 0x100n, info: 0x11, shndx: 9 },
    { name: 3, value: base + BigInt(dynamic), size: 0n, info: 0x10, shndx: 7 },
    { name: 4, value: 0n, size: 0n, info: 0x10, shndx: 0 },
  ];
  symbols.forEach((symbol, index) => {
    const at = symtab + (index + 1) * symSize;
    put32(at, nameOffsets[symbol.name]!);
    if (wide) {
      bytes[at + 4] = symbol.info;
      put16(at + 6, symbol.shndx);
      putWord(at + 8, symbol.value);
      putWord(at + 16, symbol.size);
    } else {
      putWord(at + 4, symbol.value);
      putWord(at + 8, symbol.size);
      bytes[at + 12] = symbol.info;
      put16(at + 14, symbol.shndx);
    }
  });
  if (hash) {
    put32(hashAt, 1);
    put32(hashAt + 4, names.length);
  }
  // Two relative relocations into the GOT and .bss.
  const relocations = [
    { offset: base + BigInt(got), type: wide ? 1027 : 23, addend: 0x40n },
    { offset: bss + 8n, type: wide ? 1027 : 23, addend: -8n },
  ];
  relocations.forEach((relocation, index) => {
    const at = relocAt + index * relocSize;
    putWord(at, relocation.offset);
    putWord(at + word, BigInt(relocation.type));
    if (wide) {
      if (little) bytes.writeBigInt64LE(relocation.addend, at + 16);
      else bytes.writeBigInt64BE(relocation.addend, at + 16);
    }
  });
  bytes.fill(0x90, code, code + 0x20);
  const entries: [number, bigint][] = [
    [0x6ffffffb, 0x8000000n],
    [6, base + BigInt(symtab)],
    [11, BigInt(symSize)],
    [5, base + BigInt(strtab)],
    [10, BigInt(strsz)],
    ...(hash ? ([[4, base + BigInt(hashAt)]] as [number, bigint][]) : []),
    ...(wide
      ? ([
          [7, base + BigInt(relocAt)],
          [8, BigInt(2 * relocSize)],
          [9, BigInt(relocSize)],
        ] as [number, bigint][])
      : ([
          [17, base + BigInt(relocAt)],
          [18, BigInt(2 * relocSize)],
          [19, BigInt(relocSize)],
        ] as [number, bigint][])),
    ...extra,
    [0, 0n],
  ];
  entries.forEach(([tag, value], index) => {
    putWord(dynamic + index * 2 * word, BigInt(tag));
    putWord(dynamic + index * 2 * word + word, value);
  });
  putWord(got, base + BigInt(dynamic));
  return { bytes, dynamic, code, got, strtab, symSize };
};

describe("scanElfDynamicTables", () => {
  it.each([
    [64, true, 0x40080190n, false],
    [64, false, 0xffffff8000080000n, true],
    [32, true, 0x80114n, true],
    [32, false, 0x10000n, false],
  ] as const)(
    "recovers the load base, symbols and relocations of an ELF%i image (little-endian: %s)",
    async (elfClass, little, base, hash) => {
      const { bytes, dynamic, code, got } = image({
        elfClass,
        little,
        base,
        hash,
      });
      const result = await scanElfDynamicTables(bytes, bytes.length);
      expect(result).toMatchObject({ total: 1, omitted: 0 });
      const [table] = result.items;
      expect(table).toMatchObject({
        file_offset: dynamic,
        elf_class: elfClass,
        byte_order: little ? "little" : "big",
        // The ELF64 fixtures exhaust placement attempts, leaving the total unknown.
        omitted_load_base_candidates: elfClass === 64 ? null : 0,
      });
      // Other placements may decode a shorter run of symbols; they fail
      // checks the true base passes and rank after it.
      const [candidate, ...others] = table!.load_base_candidates;
      for (const other of others)
        expect(other.checks.filter(({ passed }) => !passed)).not.toEqual([]);
      const hex = (value: bigint) => `0x${value.toString(16)}`;
      expect(candidate!.base_address).toBe(hex(base));
      expect(candidate!.dynamic_address).toBe(hex(base + BigInt(dynamic)));
      expect(
        candidate!.checks.map(({ check, passed }) => [check, passed]),
      ).toEqual([
        ["symbol-names-resolve", true],
        ["pointers-in-file", true],
        ["dynamic-address-referenced", true],
        ["dynamic-symbol", true],
        ["relocations-not-before-start", true],
      ]);
      expect(candidate!.checks[0]!.detail).toContain(
        hash ? "dt-hash" : "strtab-gap",
      );
      expect(candidate!.symbols).toEqual({
        total: 4,
        omitted: 0,
        items: [
          {
            name: "_start",
            address: hex(base + BigInt(code)),
            size: "0x20",
            type: "func",
            binding: "global",
            section_index: 6,
            location: "in-file",
            file_offset: code,
          },
          {
            name: "table_g",
            address: hex(base + 0x1000n),
            size: "0x100",
            type: "object",
            binding: "global",
            section_index: 9,
            location: "past-end",
            file_offset: null,
          },
          {
            name: "_DYNAMIC",
            address: hex(base + BigInt(dynamic)),
            size: "0x0",
            type: "notype",
            binding: "global",
            section_index: 7,
            location: "in-file",
            file_offset: dynamic,
          },
          {
            name: "external",
            address: "0x0",
            size: "0x0",
            type: "notype",
            binding: "global",
            section_index: 0,
            location: "undefined",
            file_offset: null,
          },
        ],
      });
      expect(candidate!.relocations).toEqual({
        total: 2,
        omitted: 0,
        unread_tables: [],
        items: [
          {
            table: elfClass === 64 ? "rela" : "rel",
            address: hex(base + BigInt(got)),
            type: elfClass === 64 ? 1027 : 23,
            symbol: null,
            symbol_index: 0,
            addend: elfClass === 64 ? "0x40" : null,
            location: "in-file",
          },
          {
            table: elfClass === 64 ? "rela" : "rel",
            address: hex(base + 0x1008n),
            type: elfClass === 64 ? 1027 : 23,
            symbol: null,
            symbol_index: 0,
            addend: elfClass === 64 ? "-0x8" : null,
            location: "past-end",
          },
        ],
      });
    },
  );

  it("reports a table whose string table never decodes without a load base", async () => {
    const { bytes, strtab } = image({
      elfClass: 64,
      little: true,
      base: 0x1000n,
    });
    bytes[strtab] = 0x41;
    const result = await scanElfDynamicTables(bytes, bytes.length);
    expect(result.total).toBe(1);
    expect(result.items[0]!.load_base_candidates).toEqual([]);
    expect(result.items[0]!.entries).toContainEqual({
      tag: "SYMENT",
      value: "0x18",
    });
  });

  it("reads symbols up to a gap that holds another section", async () => {
    const base = 0x40000n;
    const { bytes } = image({ elfClass: 64, little: true, base, gap: 48 });
    const [candidate] = (await scanElfDynamicTables(bytes, bytes.length))
      .items[0]!.load_base_candidates;
    expect(candidate!.base_address).toBe("0x40000");
    expect(candidate!.symbols.total).toBe(4);
  });

  it("reports a defined TLS symbol without a file offset", async () => {
    const { bytes, symSize } = image({
      elfClass: 64,
      little: true,
      base: 0x40000n,
    });
    bytes[symSize + 4] = 0x16; // _start: global, STT_TLS
    const [candidate] = (await scanElfDynamicTables(bytes, bytes.length))
      .items[0]!.load_base_candidates;
    expect(candidate!.symbols.items[0]).toMatchObject({
      name: "_start",
      type: "tls",
      location: "tls",
      file_offset: null,
    });
  });

  it("names relocation tables it could not read in full", async () => {
    const relaSize = (bytes: Buffer, dynamic: number) => dynamic + 6 * 16;
    const missing = image({ elfClass: 64, little: true, base: 0x40000n });
    missing.bytes.writeBigUInt64LE(
      0x6ffffff9n,
      relaSize(missing.bytes, missing.dynamic),
    );
    expect(
      (await scanElfDynamicTables(missing.bytes, missing.bytes.length))
        .items[0]!.load_base_candidates[0]!.relocations,
    ).toMatchObject({ total: 0, unread_tables: ["rela: no DT_RELASZ entry"] });

    const ragged = image({ elfClass: 64, little: true, base: 0x40000n });
    ragged.bytes.writeBigUInt64LE(
      2n * 24n + 5n,
      relaSize(ragged.bytes, ragged.dynamic) + 8,
    );
    expect(
      (await scanElfDynamicTables(ragged.bytes, ragged.bytes.length)).items[0]!
        .load_base_candidates[0]!.relocations,
    ).toMatchObject({
      total: 2,
      unread_tables: ["rela: last 5 byte(s) are not a whole 24-byte record"],
    });
  });

  it("finds a table that declares Android packed relocations and says they are not decoded", async () => {
    const base = 0x40000n;
    const built = image({
      elfClass: 64,
      little: true,
      base,
      extra: [
        [0x60000011, base + 0x180n],
        [0x60000012, 0x10n],
      ],
    });
    const found = (await scanElfDynamicTables(built.bytes, built.bytes.length))
      .items;
    expect(found).toHaveLength(1);
    expect(found[0]!.load_base_candidates[0]!).toMatchObject({
      base_address: "0x40000",
      relocations: {
        total: 2,
        unread_tables: [
          "android_rela: Android packed relocations are not decoded",
        ],
      },
    });
  });

  it.each([false, true])(
    "reports unread RELR tables without inventing relocation counts (mixed: %s)",
    async (mixed) => {
      const base = 0x40000n;
      const built = image({
        elfClass: 64,
        little: true,
        base,
        extra: mixed
          ? [
              [36, base + 0x180n],
              [35, 8n],
              [37, 8n],
            ]
          : [],
      });
      if (!mixed) {
        // Reuse the relocation declarations, leaving no RELA table.
        built.bytes.writeBigUInt64LE(36n, built.dynamic + 5 * 16);
        built.bytes.writeBigUInt64LE(35n, built.dynamic + 6 * 16);
        built.bytes.writeBigUInt64LE(37n, built.dynamic + 7 * 16);
      }
      const [table] = (
        await scanElfDynamicTables(built.bytes, built.bytes.length)
      ).items;
      const relocations = table!.load_base_candidates[0]!.relocations;
      expect(relocations).toMatchObject({
        total: mixed ? 2 : 0,
        omitted: 0,
        unread_tables: ["relr: packed relative relocations are not decoded"],
      });
      expect(relocations.items).toHaveLength(mixed ? 2 : 0);
    },
  );

  it("does not split MIPS64 n64 relocation records with the generic ELF64 layout", async () => {
    const base = 0x40000n;
    const built = image({
      elfClass: 64,
      little: true,
      base,
      extra: [
        [0x7000000a, 2n],
        [0x70000013, 1n],
      ],
    });
    expect(
      (await scanElfDynamicTables(built.bytes, built.bytes.length)).items[0]!
        .load_base_candidates[0]!,
    ).toMatchObject({
      base_address: "0x40000",
      relocations: {
        total: 0,
        unread_tables: [
          "rela: MIPS64 n64 records pack three relocation types in r_info and are not split",
        ],
      },
    });
  });

  it("bounds the work for many look-alike symbol table placements", async () => {
    // 64-byte cells of a null symbol, one named symbol and a 3-byte string
    // table each decode as a placement 48 bytes from its string table.
    const cells = 16_384;
    const bytes = Buffer.alloc(cells * 64 + 0x100);
    for (let cell = 0; cell < cells; cell += 1) {
      const at = cell * 64;
      bytes.writeUInt32LE(1, at + 24);
      bytes[at + 28] = 0x12;
      bytes.writeUInt16LE(1, at + 30);
      bytes.write("\0a\0", at + 48, "latin1");
    }
    const dynamic = cells * 64;
    [
      [6n, 0x10000000n],
      [5n, 0x10000000n + 48n],
      [10n, 3n],
      [11n, 24n],
      [0n, 0n],
    ].forEach(([tag, value], index) => {
      bytes.writeBigUInt64LE(tag!, dynamic + index * 16);
      bytes.writeBigUInt64LE(value!, dynamic + index * 16 + 8);
    });
    const [table] = (await scanElfDynamicTables(bytes, bytes.length)).items;
    expect(table!.load_base_candidates).toHaveLength(4);
    expect(table!.omitted_load_base_candidates).toBeNull();
  }, 5_000);

  it("finds nothing in zero-filled or patterned data", async () => {
    expect(
      (await scanElfDynamicTables(Buffer.alloc(1 << 20), 1 << 20)).total,
    ).toBe(0);
    const patterned = Buffer.alloc(1 << 16);
    for (let index = 0; index < patterned.length; index += 1)
      patterned[index] = (index * 131 + 7) & 0xff;
    expect(
      (await scanElfDynamicTables(patterned, patterned.length)).total,
    ).toBe(0);
  });
});

it("reports the dynamic-table detector and its tables in the candidate scan", async () => {
  const { bytes } = image({ elfClass: 64, little: true, base: 0x40080190n });
  const report = await scanFirmwareArchitectureCandidates({
    artifact: {
      path: "/firmware/pie.bin",
      sha256: "0".repeat(64),
      bytes: bytes.length,
    },
    prefixBytes: bytes,
  });
  expect(report.detectors).toContainEqual(
    expect.objectContaining({
      detector: "elf-dynamic-table",
      status: "matched",
    }),
  );
  expect(
    report.elf_dynamic_tables.items[0]!.load_base_candidates[0]!.base_address,
  ).toBe("0x40080190");
});

it.each([
  [32, true],
  [32, false],
  [64, true],
  [64, false],
] as const)(
  "finds an Android tag in the first ELF%i entry (little=%s)",
  async (elfClass, little) => {
    const built = image({ elfClass, little, base: 0x40000n });
    if (elfClass === 64) {
      if (little) built.bytes.writeBigUInt64LE(0x6000000fn, built.dynamic);
      else built.bytes.writeBigUInt64BE(0x6000000fn, built.dynamic);
    } else if (little) built.bytes.writeUInt32LE(0x6000000f, built.dynamic);
    else built.bytes.writeUInt32BE(0x6000000f, built.dynamic);
    const result = await scanElfDynamicTables(built.bytes, built.bytes.length);
    expect(
      result.items.some((table) => table.file_offset === built.dynamic),
    ).toBe(true);
  },
);

it.each([
  ["terminated", Buffer.from([0]), true],
  ["nonprintable suffix", Buffer.from([1, 0]), false],
  ["unterminated", Buffer.alloc(0), false],
] as const)(
  "validates a long symbol name through its %s tail",
  async (_name, tail, valid) => {
    const base = 0x40000n;
    const built = image({ elfClass: 64, little: true, base });
    const bytes = Buffer.alloc(0x3000);
    built.bytes.copy(bytes);
    const name = Buffer.concat([
      Buffer.from([0]),
      Buffer.alloc(1100, 65),
      tail,
    ]);
    name.copy(bytes, 0x800);
    for (let index = 1; index <= 4; index++) bytes.writeUInt32LE(1, index * 24);
    bytes.writeBigUInt64LE(base + 0x800n, built.dynamic + 3 * 16 + 8);
    bytes.writeBigUInt64LE(BigInt(name.length), built.dynamic + 4 * 16 + 8);
    const report = await scanElfDynamicTables(bytes, bytes.length);
    const candidate = report.items
      .find((table) => table.file_offset === built.dynamic)
      ?.load_base_candidates.find(
        (candidate) => candidate.base_address === "0x40000",
      );
    expect(candidate !== undefined).toBe(valid);
    if (valid)
      expect(candidate?.symbols.items[0]).toMatchObject({
        name: "A".repeat(1024),
        name_cut: true,
      });
  },
);

it("counts failed placement attempts and leaves later candidates unknown", async () => {
  const cells = 72;
  const bytes = Buffer.alloc(cells * 64 + 128);
  for (let cell = 0; cell < cells; cell++) {
    const at = cell * 64;
    bytes.writeUInt32LE(1, at + 24);
    bytes[at + 28] = 0x12;
    bytes.writeUInt16LE(1, at + 30);
    bytes[at + 49] = cell === cells - 1 ? 65 : 1;
  }
  const dynamic = cells * 64;
  [
    [6n, 0x10000000n],
    [5n, 0x10000030n],
    [10n, 3n],
    [11n, 24n],
    [0n, 0n],
  ].forEach(([tag, value], index) => {
    bytes.writeBigUInt64LE(tag!, dynamic + index * 16);
    bytes.writeBigUInt64LE(value!, dynamic + index * 16 + 8);
  });
  const report = await scanElfDynamicTables(bytes, bytes.length);
  expect(report.items[0]?.load_base_candidates).toEqual([]);
  expect(report.items[0]?.omitted_load_base_candidates).toBeNull();
  // The same valid placement remains discoverable before the attempt allowance.
  bytes[49] = 65;
  const control = await scanElfDynamicTables(bytes, bytes.length);
  expect(control.items[0]?.load_base_candidates.length).toBeGreaterThan(0);
});

it("retains bounded relocation rows while checking the entire table", async () => {
  const base = 0x40000n,
    built = image({ elfClass: 64, little: true, base });
  const count = 1100,
    start = 0x800,
    bytes = Buffer.alloc(start + count * 24);
  built.bytes.copy(bytes);
  bytes.writeBigUInt64LE(base + BigInt(start), built.dynamic + 5 * 16 + 8);
  bytes.writeBigUInt64LE(BigInt(count * 24), built.dynamic + 6 * 16 + 8);
  for (let index = 0; index < count; index++) {
    bytes.writeBigUInt64LE(
      index === count - 1 ? base - 1n : base + 0x200n,
      start + index * 24,
    );
    bytes.writeBigUInt64LE(8n, start + index * 24 + 8);
  }
  const report = await scanElfDynamicTables(bytes, bytes.length);
  const candidate = report.items
    .find((table) => table.file_offset === built.dynamic)!
    .load_base_candidates.find(
      (candidate) => candidate.base_address === "0x40000",
    )!;
  expect(candidate.relocations).toMatchObject({
    total: count,
    omitted: count - 1024,
  });
  expect(candidate.relocations.items).toHaveLength(1024);
  expect(
    candidate.checks.find(
      (check) => check.check === "relocations-not-before-start",
    )?.passed,
  ).toBe(false);
});

it("distinguishes unscanned relocation bytes from a range outside the file", async () => {
  const base = 0x40000n,
    built = image({ elfClass: 64, little: true, base });
  built.bytes.writeBigUInt64LE(base + 0x500n, built.dynamic + 5 * 16 + 8);
  const report = await scanElfDynamicTables(built.bytes, 0x800);
  const candidate = report.items
    .find((table) => table.file_offset === built.dynamic)!
    .load_base_candidates.find(
      (candidate) => candidate.base_address === "0x40000",
    )!;
  expect(candidate.relocations.unread_tables).toContain(
    "rela: outside the scanned bytes",
  );
  const outside = await scanElfDynamicTables(built.bytes, built.bytes.length);
  expect(
    outside.items[0]?.load_base_candidates[0]?.relocations.unread_tables,
  ).toContain("rela: outside the file");
});

it("yields so queued cancellation can stop a large scan", async () => {
  const reason = new Error("queued scan cancellation");
  let cancelled = false;
  const pending = scanElfDynamicTables(Buffer.alloc(1 << 20), 1 << 20, () => {
    if (cancelled) throw reason;
  });
  setImmediate(() => {
    cancelled = true;
  });
  await expect(pending).rejects.toBe(reason);
  expect(
    (await scanElfDynamicTables(Buffer.alloc(1 << 20), 1 << 20)).total,
  ).toBe(0);
});

it("validates shared long string suffixes without rescanning them per symbol", async () => {
  const symbols = 256;
  const strtab = (symbols + 1) * 24;
  const strsz = 256 * 1024;
  const dynamic = Math.ceil((strtab + strsz) / 16) * 16;
  const hash = dynamic + 6 * 16;
  const bytes = Buffer.alloc(hash + 8);
  bytes.fill(65, strtab + 1, strtab + strsz - 1);
  for (let index = 1; index <= symbols; index++) {
    bytes.writeUInt32LE(index, index * 24);
    bytes[index * 24 + 4] = 0x12;
    bytes.writeUInt16LE(1, index * 24 + 6);
  }
  const base = 0x10000000n;
  [
    [6n, base],
    [5n, base + BigInt(strtab)],
    [10n, BigInt(strsz)],
    [11n, 24n],
    [4n, base + BigInt(hash)],
    [0n, 0n],
  ].forEach(([tag, value], index) => {
    bytes.writeBigUInt64LE(tag!, dynamic + index * 16);
    bytes.writeBigUInt64LE(value!, dynamic + index * 16 + 8);
  });
  bytes.writeUInt32LE(1, hash);
  bytes.writeUInt32LE(symbols + 1, hash + 4);
  let checkpoints = 0;
  const result = await scanElfDynamicTables(bytes, bytes.length, () => {
    checkpoints++;
  });
  const candidate = result.items
    .find((table) => table.file_offset === dynamic)
    ?.load_base_candidates.find((value) => value.base_address === "0x10000000");
  expect(candidate?.symbols.total).toBe(symbols);
  expect(candidate?.symbols.items.every((symbol) => symbol.name_cut)).toBe(
    true,
  );
  // Input windows are visited a bounded number of times, independent of how
  // many symbol offsets refer into the same long printable suffix.
  expect(checkpoints).toBeLessThan(10 * (Math.ceil(bytes.length / 65536) + 1));
});

/** Literal dynamic entries with addresses too far apart for a decoded load base. */
const rawDynamicTable = (
  elfClass: 32 | 64,
  little: boolean,
  extra: readonly (readonly [bigint, bigint])[] = [],
  start = 0,
  size = 256,
) => {
  const width = elfClass / 8;
  const stride = width * 2;
  const entries: readonly (readonly [bigint, bigint])[] = [
    [6n, 0x100000n],
    [5n, 0x200000n],
    [10n, 16n],
    [11n, elfClass === 64 ? 24n : 16n],
    ...extra,
    [0n, 123n],
  ];
  const bytes = Buffer.alloc(
    Math.max(size, start + entries.length * stride),
    255,
  );
  const write = (at: number, value: bigint) => {
    if (width === 8) {
      if (little) bytes.writeBigUInt64LE(value, at);
      else bytes.writeBigUInt64BE(value, at);
    } else if (little) bytes.writeUInt32LE(Number(value), at);
    else bytes.writeUInt32BE(Number(value), at);
  };
  entries.forEach(([tag, value], index) => {
    write(start + index * stride, tag);
    write(start + index * stride + width, value);
  });
  return { bytes, write, stride, width };
};

it("decodes overlapping rejected dynamic candidates with bounded linear reads", async () => {
  for (const size of [8192, 16384]) {
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size; at += 8) bytes.writeBigUInt64LE(1n, at);
    const u32 = vi.spyOn(BinaryReader.prototype, "u32");
    const word = vi.spyOn(BinaryReader.prototype, "word");
    try {
      expect((await scanElfDynamicTables(bytes, size)).total).toBe(0);
      expect(
        u32.mock.calls.length + word.mock.calls.length,
      ).toBeLessThanOrEqual(4 * size + 32);
    } finally {
      u32.mockRestore();
      word.mockRestore();
    }
  }
});

it("recognizes valid suffixes and preserves the 512-entry boundary in every layout", async () => {
  for (const elfClass of [32, 64] as const)
    for (const little of [false, true]) {
      const matches = async (fixture: ReturnType<typeof rawDynamicTable>) =>
        (
          await scanElfDynamicTables(fixture.bytes, fixture.bytes.length)
        ).items.some(
          (item) =>
            item.file_offset === 0 &&
            item.elf_class === elfClass &&
            item.byte_order === (little ? "little" : "big"),
        );
      expect(await matches(rawDynamicTable(elfClass, little))).toBe(true);
      expect(
        await matches(rawDynamicTable(elfClass, little, [[6n, 0x100000n]])),
      ).toBe(false);
      const invalidSize = rawDynamicTable(elfClass, little);
      invalidSize.write(3 * invalidSize.stride + invalidSize.width, 99n);
      expect(await matches(invalidSize)).toBe(false);
      expect(
        await matches(
          rawDynamicTable(
            elfClass,
            little,
            Array.from({ length: 507 }, () => [1n, 1n] as const),
            0,
            0,
          ),
        ),
      ).toBe(true);
      expect(
        await matches(
          rawDynamicTable(
            elfClass,
            little,
            Array.from({ length: 508 }, () => [1n, 1n] as const),
            0,
            0,
          ),
        ),
      ).toBe(false);
      const prefix = rawDynamicTable(elfClass, little);
      const suffix = rawDynamicTable(elfClass, little, [], 0, 0);
      const bytes = Buffer.alloc(8192 + suffix.bytes.length, 255);
      for (let at = 0; at < 8192; at += prefix.stride)
        prefix.bytes.copy(bytes, at, 0, prefix.stride);
      suffix.bytes.copy(bytes, 8192);
      expect(
        (await scanElfDynamicTables(bytes, bytes.length)).items.some(
          (item) => item.file_offset === 8192 && item.elf_class === elfClass,
        ),
      ).toBe(true);
    }
});

it("retains tables whose string range lies beyond the scanned prefix", async () => {
  const { bytes, write } = rawDynamicTable(32, true, [], 4, 64);
  write(24, 128n);
  const report = await scanElfDynamicTables(bytes, 256);
  expect(report.items).toMatchObject([
    { file_offset: 4, load_base_candidates: [] },
  ]);
  for (const invalid of [0n, 257n]) {
    write(24, invalid);
    expect((await scanElfDynamicTables(bytes, 256)).total).toBe(0);
  }
});

it("observes queued cancellation when consecutive tables jump across checkpoints", async () => {
  const table = rawDynamicTable(32, true, [], 0, 0).bytes;
  const bytes = Buffer.alloc(4 + 2000 * table.length, 255);
  for (let index = 0; index < 2000; index++)
    table.copy(bytes, 4 + index * table.length);
  const reason = new Error("queued dynamic-table cancellation");
  let cancelled = false;
  const pending = scanElfDynamicTables(bytes, bytes.length, () => {
    if (cancelled) throw reason;
  });
  setImmediate(() => {
    cancelled = true;
  });
  await expect(pending).rejects.toBe(reason);
  const copies = vi.spyOn(FifoQueue.prototype, "toArray");
  try {
    const complete = await scanElfDynamicTables(bytes, bytes.length);
    expect(complete.total).toBe(2000);
    expect(complete.items).toHaveLength(8);
    expect(complete.omitted).toBe(1992);
    expect(copies).not.toHaveBeenCalled();
    for (const item of complete.items)
      expect(item.entries.map((entry) => entry.tag)).toEqual([
        "SYMTAB",
        "STRTAB",
        "STRSZ",
        "SYMENT",
      ]);
  } finally {
    copies.mockRestore();
  }
});
