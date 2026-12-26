import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { withElfExtendedNumbering } from "../../../tests/fixtures/elfExtendedNumbering.js";
import { createDeferred } from "../../../tests/fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../../tests/fixtures/lifecycleAcknowledgement.js";
import { BinaryFormatFailure } from "../../domain/binaryContainer.js";
import { ParseFailureError } from "../../domain/parseFailure.js";
import {
  inspectElfDependenciesInputSchema,
  elfDependenciesSchema,
  MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS,
} from "../../domain/native/elfDependencies.js";
import { readElfDependencies } from "../../domain/desktop/elfDependencies.js";
import { readElfHardening } from "../hardening/ElfHardening.js";
import { elfDependencyFixture, elfHash } from "./ElfDependencies.fixture.js";
import { elfFixtureByteSource } from "./ElfByteSource.fixture.js";
import { parseElfDependenciesFromHandle } from "./ElfDependencyParser.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";

const artifactPath = "/artifacts/program";

const parse = async (
  bytes: Buffer,
  extra: {
    readonly max_needed?: number;
    readonly max_versions?: number;
    readonly max_imports?: number;
    readonly max_dynamic_symbols?: number;
  } = {},
) =>
  elfDependenciesSchema.parse(
    await parseElfDependenciesFromHandle(
      elfFixtureByteSource(bytes),
      {
        path: artifactPath,
        sha256: "ab".repeat(32),
        bytes: bytes.length,
      },
      inspectElfDependenciesInputSchema.parse({
        path: artifactPath,
        ...extra,
      }),
      async () => {},
    ),
  );

it.each([
  { bits: 32, little: false, kind: "sections" },
  { bits: 64, little: true, kind: "sections" },
  { bits: 32, little: true, kind: "names" },
  { bits: 64, little: false, kind: "names" },
  { bits: 32, little: false, kind: "programs" },
  { bits: 64, little: true, kind: "programs" },
] as const)(
  "retains dependency facts with extended $kind numbering in ELF$bits (little=$little)",
  async ({ bits, little, kind }) => {
    const original = elfDependencyFixture({ bits, little, omitHash: true });
    const control = await parse(original);
    const report = await parse(withElfExtendedNumbering(original, kind));
    expect({ ...report, artifact: control.artifact }).toEqual(control);
    expect(report.imports.map(({ name }) => name)).toEqual([
      "printf",
      "memcpy",
      "_ZSt4cout",
      "abort",
      "_exit",
    ]);
  },
);

it("rejects an invalid extended program count before returning dependency facts", async () => {
  const bytes = withElfExtendedNumbering(elfDependencyFixture(), "programs");
  const sectionZero = Number(bytes.readBigUInt64LE(40));
  bytes.writeUInt32LE(0xfffe, sectionZero + 44);
  await expect(parse(bytes)).rejects.toThrow(
    "invalid ELF extended program count",
  );
});

it("rejects truncated extended tables before returning dependency facts", async () => {
  const bytes = withElfExtendedNumbering(elfDependencyFixture(), "sections");
  await expect(parse(bytes.subarray(0, -1))).rejects.toThrow(
    /truncated ELF section header table/u,
  );
});

const defaultNeeded = ["libstdc++.so.6", "libm.so.6", "libc.so.6"];

it.each([
  { bits: 32, little: false },
  { bits: 64, little: true },
] as const)(
  "reports a partial PT_DYNAMIC row in ELF$bits without discarding earlier dependencies",
  async ({ bits, little }) => {
    const width = bits === 64 ? 16 : 8;
    for (const extra of [width, 1, 1 - width]) {
      const bytes = elfDependencyFixture({
        bits,
        little,
        stripped: true,
        interpreter: null,
        dynamicTailBytes: extra,
      });
      const report = await parse(bytes);
      expect(report.needed.map(({ name }) => name)).toEqual(defaultNeeded);
      const desktop = await readElfDependencies(
        async (offset, size) => bytes.subarray(offset, offset + size),
        bytes.length,
      );
      if (extra === width) {
        expect(report.coverage.status).toBe("complete");
        expect(desktop).toMatchObject({
          ok: true,
          value: { needed: defaultNeeded },
        });
        expect(readElfHardening(bytes).format).toBe("elf");
      } else {
        expect(report.coverage.status).toBe("partial");
        expect(report.issues).toContainEqual({
          code: "malformed_entry",
          location: `0x${(bytes.length - 1).toString(16)}`,
          message: "ELF PT_DYNAMIC size is not a whole number of entries",
        });
        expect(desktop).toMatchObject({
          ok: false,
          error: {
            kind: "unreadable",
            reason: "ELF PT_DYNAMIC size is not a whole number of entries",
          },
        });
        expect(() => readElfHardening(bytes)).toThrow(
          "ELF PT_DYNAMIC size is not a whole number of entries",
        );
      }
    }
  },
);

const elf64ProgramHeaders = (original: Buffer) => {
  const phoff = Number(original.readBigUInt64LE(32));
  const phentsize = original.readUInt16LE(54);
  const phnum = original.readUInt16LE(56);
  const programHeaders = Array.from(
    { length: phnum },
    (_, index) => phoff + index * phentsize,
  );
  return { phoff, phentsize, phnum, programHeaders };
};

const elf64DynamicTags = (original: Buffer, headers: readonly number[]) => {
  const dynamic = headers.find((offset) => original.readUInt32LE(offset) === 2);
  if (dynamic === undefined) throw new Error("Expected PT_DYNAMIC");
  const start = Number(original.readBigUInt64LE(dynamic + 8));
  const count = Number(original.readBigUInt64LE(dynamic + 32)) / 16;
  return new Map(
    Array.from({ length: count }, (_, index) => {
      const offset = start + index * 16;
      return [
        original.readBigInt64LE(offset),
        original.readBigUInt64LE(offset + 8),
      ];
    }),
  );
};

const shortenElf64IdentityLoad = (
  original: Buffer,
  bytes: Buffer,
  { phoff, programHeaders }: ReturnType<typeof elf64ProgramHeaders>,
  end: bigint,
) => {
  const load = programHeaders.find(
    (offset) => original.readUInt32LE(offset) === 1,
  );
  if (load === undefined) throw new Error("Expected PT_LOAD");
  const movedLoad = original.length + load - phoff;
  bytes.writeBigUInt64LE(end, movedLoad + 32);
  bytes.writeBigUInt64LE(end, movedLoad + 40);
};

const appendElf64ZeroFill = (
  original: Buffer,
  { phoff, phentsize, phnum }: ReturnType<typeof elf64ProgramHeaders>,
) => {
  const bytes = Buffer.concat([
    original,
    Buffer.alloc((phnum + 1) * phentsize),
  ]);
  original.copy(bytes, original.length, phoff, phoff + phnum * phentsize);
  bytes.writeBigUInt64LE(BigInt(original.length), 32);
  bytes.writeUInt16LE(phnum + 1, 56);
  const alias = original.length + phnum * phentsize;
  bytes.writeUInt32LE(1, alias);
  bytes.writeUInt32LE(4, alias + 4);
  bytes.writeBigUInt64LE(1n, alias + 40);
  bytes.writeBigUInt64LE(1n, alias + 48);
  return { bytes, alias };
};

it.each([
  { stripped: true, unmappedTail: false },
  { stripped: false, unmappedTail: false },
  { stripped: false, unmappedTail: true },
])(
  "leaves dynamic strings unknown on a zero-fill overlap (stripped: $stripped, unmapped tail: $unmappedTail)",
  async ({ stripped, unmappedTail }) => {
    const original = elfDependencyFixture({ bits: 64, little: true, stripped });
    const headers = elf64ProgramHeaders(original);
    const tags = elf64DynamicTags(original, headers.programHeaders);
    const stringAddress = tags.get(5n);
    const stringSize = tags.get(10n);
    if (stringAddress === undefined || stringSize === undefined)
      throw new Error("Expected DT_STRTAB and DT_STRSZ");
    const { bytes, alias } = appendElf64ZeroFill(original, headers);
    if (unmappedTail)
      shortenElf64IdentityLoad(original, bytes, headers, stringAddress + 2n);
    bytes.writeBigUInt64LE(stringAddress + stringSize, alias + 16);
    expect((await parse(bytes)).needed.map(({ name }) => name)).toEqual(
      defaultNeeded,
    );

    bytes.writeBigUInt64LE(stringAddress + 1n, alias + 16);
    const report = await parse(bytes);
    expect(report.needed.map(({ name }) => name)).toEqual([null, null, null]);
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "table_unavailable",
        message: "ELF dynamic string table has ambiguous file mappings",
      }),
    );
  },
);

it.each([false, true])(
  "keeps independent dependency names when dynamic symbol bytes disagree (string table gap: %s)",
  async (stringGap) => {
    const original = elfDependencyFixture();
    const headers = elf64ProgramHeaders(original);
    const tags = elf64DynamicTags(original, headers.programHeaders);
    const symtab = tags.get(6n);
    const strtab = tags.get(5n);
    if (symtab === undefined || strtab === undefined)
      throw new Error("Expected DT_SYMTAB and DT_STRTAB");
    const { bytes, alias } = appendElf64ZeroFill(original, headers);
    if (stringGap)
      shortenElf64IdentityLoad(original, bytes, headers, strtab + 2n);
    bytes.writeBigUInt64LE(BigInt(original.length), alias + 16);
    expectImportNames((await parse(bytes)).imports.map(({ name }) => name));

    bytes.writeBigUInt64LE(symtab + 24n, alias + 16);
    const report = await parse(bytes);
    expect(report.needed.map(({ name }) => name)).toEqual(defaultNeeded);
    expect(report.imports).toEqual([]);
    expect(report.coverage.status).toBe("partial");
  },
);

const versionTableIssue = (table: {
  readonly location: { readonly offset: number } | null;
}) => {
  if (table.location === null)
    throw new Error("Expected a version table range");
  return expect.objectContaining({
    code: "version_unresolved",
    location: `0x${table.location.offset.toString(16)}`,
  });
};

it.each([
  [64, true],
  [32, false],
] as const)(
  "reports DT_NEEDED, RUNPATH tokens, GNU versions, and imports for ELF%s %s",
  async (bits, little) => {
    const report = await parse(elfDependencyFixture({ bits, little }));
    expect(report).toMatchObject({
      format: bits === 64 ? "elf64" : "elf32",
      byte_order: little ? "little" : "big",
      machine: bits === 64 ? 62 : 8,
      architecture: bits === 64 ? "amd64" : "mips",
      type: 3,
      type_name: "shared",
      interpreter: {
        status: "present",
        path:
          bits === 64 ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux.so.2",
      },
      dynamic: {
        status: "present",
        soname: { name: "libdemo.so.1" },
        runpath: {
          raw: "$ORIGIN/../lib",
          entries: ["$ORIGIN/../lib"],
          tokens: ["$ORIGIN"],
        },
        flags: { raw: 0x9, names: ["ORIGIN", "BIND_NOW"], unrecognized: 0 },
        flags_1: {
          raw: 0x08000881,
          names: ["NOW", "ORIGIN", "NODEFLIB", "PIE"],
          unrecognized: 0,
        },
      },
      coverage: { status: "complete", examined_needed: 3, examined_imports: 5 },
      issues: [],
    });
    expect(report.needed.map((entry) => [entry.index, entry.name])).toEqual(
      defaultNeeded.map((name, index) => [index, name]),
    );
    expect(
      report.version_requirements.files.map((file) => [
        file.file,
        file.versions.map((version) => [
          version.name,
          version.index,
          version.hash,
          version.flags.weak,
        ]),
      ]),
    ).toEqual([
      [
        "libc.so.6",
        [
          ["GLIBC_2.2.5", 2, elfHash("GLIBC_2.2.5"), false],
          ["GLIBC_2.34", 3, elfHash("GLIBC_2.34"), false],
        ],
      ],
      [
        "libstdc++.so.6",
        [["GLIBCXX_3.4.29", 4, elfHash("GLIBCXX_3.4.29"), false]],
      ],
    ]);
    expect(report.version_definitions.names).toEqual([
      { name: "libdemo.so.1", index: 1, base: true },
    ]);
    expect(report.derived_version_maxima).toEqual([
      { namespace: "GLIBC", maximum: "GLIBC_2.34", evidence_kind: "derived" },
      {
        namespace: "GLIBCXX",
        maximum: "GLIBCXX_3.4.29",
        evidence_kind: "derived",
      },
    ]);
    expect(
      report.imports.map((entry) => [
        entry.name,
        entry.binding,
        entry.type,
        entry.version,
      ]),
    ).toEqual([
      [
        "printf",
        "global",
        "function",
        {
          index: 3,
          hidden: false,
          name: "GLIBC_2.34",
          file: "libc.so.6",
          status: "resolved",
        },
      ],
      [
        "memcpy",
        "global",
        "function",
        {
          index: 2,
          hidden: false,
          name: "GLIBC_2.2.5",
          file: "libc.so.6",
          status: "resolved",
        },
      ],
      [
        "_ZSt4cout",
        "global",
        "object",
        {
          index: 4,
          hidden: false,
          name: "GLIBCXX_3.4.29",
          file: "libstdc++.so.6",
          status: "resolved",
        },
      ],
      [
        "abort",
        "global",
        "function",
        {
          index: 1,
          hidden: false,
          name: null,
          file: null,
          status: "unversioned",
        },
      ],
      [
        "_exit",
        "global",
        "function",
        {
          index: 2,
          hidden: true,
          name: "GLIBC_2.2.5",
          file: "libc.so.6",
          status: "resolved",
        },
      ],
    ]);
    expect(report.coverage.examined_versions).toBe(6);
    expect(report.limitations.join(" ")).toContain("dynamic loader");
  },
);

const expectImportNames = (names: readonly (string | null)[]) =>
  expect(names).toEqual(["printf", "memcpy", "_ZSt4cout", "abort", "_exit"]);

it("keeps duplicate DT_NEEDED names in file order", async () => {
  const report = await parse(
    elfDependencyFixture({ needed: ["libc.so.6", "libc.so.6", "libm.so.6"] }),
  );
  expect(report.needed.map((entry) => entry.name)).toEqual([
    "libc.so.6",
    "libc.so.6",
    "libm.so.6",
  ]);
});

it("reports an empty complete inventory when PT_DYNAMIC is absent", async () => {
  const report = await parse(
    elfDependencyFixture({ omitDynamic: true, interpreter: null }),
  );
  expect(report).toMatchObject({
    interpreter: { status: "absent", path: null, location: null },
    dynamic: {
      status: "absent",
      location: null,
      soname: null,
      rpath: null,
      runpath: null,
      flags: null,
      flags_1: null,
    },
    needed: [],
    imports: [],
    coverage: {
      status: "complete",
      examined_needed: 0,
      examined_versions: 0,
      examined_imports: 0,
    },
    issues: [],
  });
  expect(report.limitations[0]).toContain("No PT_DYNAMIC");
});

it("falls back to PT_DYNAMIC and DT_* virtual addresses when section headers are stripped", async () => {
  const report = await parse(elfDependencyFixture({ stripped: true }));
  expect(report.coverage.status).toBe("complete");
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
  expect(report.dynamic.soname?.name).toBe("libdemo.so.1");
  expect(report.dynamic.runpath?.tokens).toEqual(["$ORIGIN"]);
  expectImportNames(report.imports.map((entry) => entry.name));
  expect(report.version_requirements.files[0]?.file).toBe("libc.so.6");

  const blocked = await parse(
    elfDependencyFixture({ stripped: true, versymZeroFillOffset: 1 }),
  );
  expect(blocked.imports).toEqual(
    report.imports.map((entry) => ({ ...entry, version: null })),
  );
  expect(blocked.coverage.status).toBe("partial");
  expect(blocked.issues).toContainEqual(
    expect.objectContaining({
      code: "table_unavailable",
      message:
        "GNU versym table could not be located from section headers or DT_VERSYM",
    }),
  );
});

it.each([
  { table: "version_requirements", tag: 0x6ffffffen, leading: 48 },
  { table: "version_definitions", tag: 0x6ffffffcn, leading: 28 },
] as const)(
  "keeps only the mapped $table prefix when a later load translates differently",
  async ({ table, tag, leading }) => {
    const original = elfDependencyFixture({
      stripped: true,
      verdef: [
        { name: "libdemo.so.1", index: 1, flags: 1 },
        { name: "DEMO_1.0", index: 5 },
      ],
    });
    const headers = elf64ProgramHeaders(original);
    const start = elf64DynamicTags(original, headers.programHeaders).get(tag);
    if (start === undefined)
      throw new Error("Expected the selected dynamic version table");
    const { bytes, alias } = appendElf64ZeroFill(original, headers);
    const boundary = start + BigInt(leading);
    for (const field of [16, 24])
      bytes.writeBigUInt64LE(boundary, alias + field);
    bytes.writeBigUInt64LE(1n, alias + 32);
    bytes.writeBigUInt64LE(boundary, alias + 8);
    const intact = await parse(bytes);
    expect(intact.coverage.status).toBe("complete");

    bytes.writeBigUInt64LE(0n, alias + 8);
    const blocked = await parse(bytes);
    const expectedTable = intact[table];
    expect(blocked[table]).toMatchObject({
      status: "unreadable",
      location: { offset: Number(start), bytes: leading },
      ...("files" in expectedTable
        ? { files: expectedTable.files.slice(0, 1) }
        : { names: expectedTable.names.slice(0, 1) }),
    });
    expect(blocked.coverage.status).toBe("partial");
    expect(blocked.needed).toEqual(intact.needed);
    expect(blocked.imports).toEqual(
      table === "version_definitions"
        ? intact.imports
        : intact.imports.map((row) =>
            row.name === "_ZSt4cout"
              ? {
                  ...row,
                  version: {
                    index: 4,
                    hidden: false,
                    name: null,
                    file: null,
                    status: "unknown",
                  },
                }
              : row,
          ),
    );
  },
);

it("reads a stripped DT_HASH that crosses two adjacent PT_LOAD mappings", async () => {
  const report = await parse(
    elfDependencyFixture({ stripped: true, splitLoadAtHash: true }),
  );
  expect(report.coverage.status).toBe("complete");
  expectImportNames(report.imports.map((entry) => entry.name));
});

it("keeps the symbol section when the dynamic hash count is only file-backed", async () => {
  const base = elfDependencyFixture({ splitLoadAtHash: true });
  const { programHeaders } = elf64ProgramHeaders(base);
  const tags = elf64DynamicTags(base, programHeaders);
  const hash = tags.get(4n);
  const dynsym = tags.get(6n);
  const tail = programHeaders.filter(
    (header) => base.readUInt32LE(header) === 1,
  )[1];
  if (hash === undefined || dynsym === undefined || tail === undefined)
    throw new Error("Expected hash and symbol tables in two loads");
  const original = await parse(base);
  for (const start of [hash + 12n, dynsym]) {
    const bytes = Buffer.from(base);
    const skipped = start - bytes.readBigUInt64LE(tail + 8);
    for (const field of [8, 16, 24])
      bytes.writeBigUInt64LE(start, tail + field);
    const remaining = bytes.readBigUInt64LE(tail + 32) - skipped;
    for (const field of [32, 40])
      bytes.writeBigUInt64LE(remaining, tail + field);
    bytes.writeUInt32LE(2, Number(hash) + 4);
    const report = await parse(bytes);
    expect(report.imports, `post-gap load at 0x${start.toString(16)}`).toEqual(
      original.imports,
    );
    expect(report.coverage.status).toBe("complete");
  }
});

it.each([
  { machine: 22, little: false },
  { machine: 0x9026, little: true },
] as const)(
  "reads eight-byte DT_HASH entries for 64-bit machine $machine",
  async ({ machine, little }) => {
    for (const stripped of [false, true]) {
      const report = await parse(
        elfDependencyFixture({ machine, little, stripped }),
      );
      expect(report.issues).toEqual([]);
      expect(report.coverage.status).toBe("complete");
      expectImportNames(report.imports.map((entry) => entry.name));
    }
  },
);

it("counts stripped dynsym rows from DT_GNU_HASH when DT_HASH is absent", async () => {
  const report = await parse(
    elfDependencyFixture({ stripped: true, omitHash: true, gnuHash: true }),
  );
  expect(report.coverage.status).toBe("complete");
  expectImportNames(report.imports.map((entry) => entry.name));
});

it("reports the symbol count as unavailable when a DT_GNU_HASH bucket precedes its first symbol", async () => {
  const report = await parse(
    elfDependencyFixture({
      stripped: true,
      omitHash: true,
      gnuHash: true,
      gnuBucketBelowFirstSymbol: true,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual([]);
  expect(
    report.issues.some((issue) => issue.code === "table_unavailable"),
  ).toBe(true);
});

it("reports the symbol count as unavailable when every DT_GNU_HASH bucket is empty", async () => {
  const report = await parse(
    elfDependencyFixture({
      stripped: true,
      omitHash: true,
      gnuHash: true,
      gnuEmptyBuckets: true,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual([]);
  expect(
    report.issues.some((issue) => issue.code === "table_unavailable"),
  ).toBe(true);
});

it("keeps a complete empty import list when a stripped image has no hash table", async () => {
  const report = await parse(
    elfDependencyFixture({ stripped: true, omitHash: true }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual([]);
  expect(
    report.issues.some((issue) => issue.code === "table_unavailable"),
  ).toBe(true);
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
});

it("accepts ET_EXEC images as a loadable dynamic-dependency inventory", async () => {
  const report = await parse(elfDependencyFixture({ type: 2 }));
  expect(report.type).toBe(2);
  expect(report.type_name).toBe("executable");
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
});

it("keeps an unknown versym index explicit and marks coverage partial", async () => {
  const report = await parse(
    elfDependencyFixture({
      imports: [{ name: "mystery", version: 99 }],
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual([
    expect.objectContaining({
      name: "mystery",
      version: {
        index: 99,
        hidden: false,
        name: null,
        file: null,
        status: "unknown",
      },
    }),
  ]);
  expect(
    report.issues.some((issue) => issue.code === "version_unresolved"),
  ).toBe(true);
});

it("reports RPATH entries and ${} search tokens as written", async () => {
  const report = await parse(
    elfDependencyFixture({
      rpath: "$ORIGIN:$LIB:${PLATFORM}/lib:",
      runpath: null,
    }),
  );
  expect(report.dynamic.rpath).toEqual({
    raw: "$ORIGIN:$LIB:${PLATFORM}/lib:",
    entries: ["$ORIGIN", "$LIB", "${PLATFORM}/lib", ""],
    tokens: ["$ORIGIN", "$LIB", "$PLATFORM"],
  });
  expect(report.dynamic.runpath).toBeNull();
});

it("refuses non-loadable inputs with their corresponding format guidance", async () => {
  for (const [bytes, kind, detail] of [
    [elfDependencyFixture({ type: 1 }), "malformed", "inspect_kernel_module"],
    [elfDependencyFixture({ type: 4 }), "malformed", "inspect_recorded_crash"],
    [Buffer.from("\x7fEL"), "truncated", "ELF identification is truncated"],
    [Buffer.from("not an elf"), "unrecognized", "not an ELF image"],
  ] as const) {
    const result = parse(bytes);
    await expect(result).rejects.toBeInstanceOf(BinaryFormatFailure);
    await expect(result).rejects.toMatchObject({
      failure: { kind, detail: expect.stringContaining(detail) },
    });
  }
});

it("keeps the readable prefix when a GNU version chain ends before its count", async () => {
  const healthy = await parse(elfDependencyFixture());
  const verneed = await parse(
    elfDependencyFixture({ earlyVersionLinkEnd: "verneed" }),
  );
  expect(verneed.coverage.status).toBe("partial");
  expect(verneed.needed).toEqual(healthy.needed);
  expect(verneed.version_requirements.status).toBe("unreadable");
  expect(verneed.version_requirements.files.map((file) => file.file)).toEqual([
    "libc.so.6",
  ]);
  expect(verneed.issues).toContainEqual(
    versionTableIssue(healthy.version_requirements),
  );

  const vernaux = await parse(
    elfDependencyFixture({ earlyVersionLinkEnd: "vernaux" }),
  );
  expect(vernaux.coverage.status).toBe("partial");
  expect(vernaux.needed).toEqual(healthy.needed);
  expect(vernaux.version_requirements.status).toBe("unreadable");
  expect(vernaux.version_requirements.files).toEqual([]);
  expect(vernaux.issues).toContainEqual(
    versionTableIssue(healthy.version_requirements),
  );
});

it("reports a dynamic string past the scan limit as a limit, not unterminated", async () => {
  const soname = `lib${"s".repeat(70000)}.so`;
  const report = await parse(elfDependencyFixture({ soname }));
  expect(report.dynamic.soname?.name).toBeNull();
  expect(report.coverage.status).toBe("partial");
  const issue = report.issues.find((entry) => entry.code === "name_unreadable");
  expect(issue?.message).toMatch(/65536-byte string scan limit/u);
  expect(issue?.message).not.toMatch(/unterminated/u);
});

it("reports GNU version tables with an unsupported revision as unreadable", async () => {
  const verneed = await parse(
    elfDependencyFixture({ unsupportedVersionRevision: "verneed" }),
  );
  expect(verneed.coverage.status).toBe("partial");
  expect(verneed.version_requirements).toMatchObject({
    status: "unreadable",
    files: [],
  });
  expect(
    verneed.imports.some((entry) => entry.version?.status === "resolved"),
  ).toBe(false);
  expect(verneed.issues).toContainEqual(
    expect.objectContaining({ code: "version_unresolved" }),
  );

  const verdef = await parse(
    elfDependencyFixture({ unsupportedVersionRevision: "verdef" }),
  );
  expect(verdef.coverage.status).toBe("partial");
  expect(verdef.version_definitions).toMatchObject({
    status: "unreadable",
    names: [],
  });
});

it.each([
  {
    label: "declares no auxiliary records",
    auxiliary: { count: 0, next: 0 },
  },
  {
    label: "declares more auxiliary records than it holds",
    auxiliary: { count: 2, next: 8 },
  },
  {
    label: "ends its auxiliary chain with a zero link before its count",
    auxiliary: { count: 2, next: 0 },
  },
  {
    label: "links past its declared auxiliary count",
    auxiliary: { count: 1, next: 8 },
  },
])("reports a GNU version definition that $label", async ({ auxiliary }) => {
  const healthy = await parse(elfDependencyFixture());
  const report = await parse(
    elfDependencyFixture({ verdefAuxiliary: auxiliary }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.version_definitions).toMatchObject({
    status: "unreadable",
    location: healthy.version_definitions.location,
    names: [],
  });
  const unresolved = report.issues.filter(
    (entry) => entry.code === "version_unresolved",
  );
  expect(unresolved).toHaveLength(1);
  expect(unresolved[0]?.location).toMatch(/^0x[0-9a-f]+$/u);
  expect(report.needed).toEqual(healthy.needed);
  expect(report.version_requirements).toEqual(healthy.version_requirements);
});

it("reports a GNU version chain that continues past its declared count", async () => {
  const healthy = await parse(elfDependencyFixture());
  const verneed = await parse(
    elfDependencyFixture({ danglingVersionLink: "verneed" }),
  );
  expect(verneed.coverage.status).toBe("partial");
  expect(verneed.version_requirements.status).toBe("unreadable");
  expect(verneed.version_requirements.files.map((file) => file.file)).toEqual([
    "libc.so.6",
    "libstdc++.so.6",
  ]);
  expect(verneed.issues).toContainEqual(
    versionTableIssue(healthy.version_requirements),
  );

  const vernaux = await parse(
    elfDependencyFixture({ danglingVersionLink: "vernaux" }),
  );
  expect(vernaux.coverage.status).toBe("partial");
  expect(vernaux.version_requirements.status).toBe("unreadable");
  expect(vernaux.version_requirements.files.map((file) => file.file)).toEqual([
    "libc.so.6",
  ]);
  expect(vernaux.issues).toContainEqual(
    versionTableIssue(healthy.version_requirements),
  );

  const verdef = await parse(
    elfDependencyFixture({ danglingVersionLink: "verdef" }),
  );
  expect(verdef.coverage.status).toBe("partial");
  expect(verdef.version_definitions.status).toBe("unreadable");
  expect(verdef.version_definitions.names.map((entry) => entry.name)).toEqual([
    "libdemo.so.1",
  ]);
  expect(verdef.issues).toContainEqual(
    versionTableIssue(healthy.version_definitions),
  );
});

it.each([
  [".gnu.version_r", "GNU version requirements"],
  [".gnu.version_d", "GNU version definitions"],
] as const)(
  "clamps a %s section that declares bytes past the file end",
  async (oversizedSection, label) => {
    const bytes = elfDependencyFixture({ oversizedSection });
    const intact = await parse(elfDependencyFixture());
    const report = await parse(bytes);
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "malformed_entry",
        message: expect.stringContaining(label),
      }),
    );
    expect(report.needed).toEqual(intact.needed);
    expect(report.imports).toEqual(intact.imports);
    expect(report.version_requirements.files).toEqual(
      intact.version_requirements.files,
    );
    expect(report.version_definitions.names).toEqual(
      intact.version_definitions.names,
    );
    for (const { location } of [
      report.version_requirements,
      report.version_definitions,
    ]) {
      if (location === null) throw new Error("Expected a version table range");
      expect(location.offset + location.bytes).toBeLessThanOrEqual(
        bytes.length,
      );
    }
  },
);

it.each([".dynsym", ".gnu.version"])(
  "keeps imports when %s declares bytes past the file end",
  async (oversizedSection) => {
    const report = await parse(elfDependencyFixture({ oversizedSection }));
    expect(report.coverage.status).toBe("partial");
    expect(report.imports).toEqual(
      (await parse(elfDependencyFixture())).imports,
    );
  },
);

it("keeps readable facts when the .hash fallback section is past the file end", async () => {
  const intact = await parse(elfDependencyFixture());
  const report = await parse(
    elfDependencyFixture({
      oversizedSection: ".dynsym",
      displacedSection: ".hash",
      omitHashTag: true,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.needed).toEqual(intact.needed);
  expect(report.version_requirements.files).toEqual(
    intact.version_requirements.files,
  );
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message: expect.stringContaining(".hash section header"),
    }),
  );
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "table_unavailable",
      message: expect.stringContaining("Dynamic symbol count"),
    }),
  );
});

it("takes the symbol count from GNU hash when .hash is past the file end", async () => {
  const report = await parse(
    elfDependencyFixture({
      oversizedSection: ".dynsym",
      displacedSection: ".hash",
      omitHashTag: true,
      gnuHash: true,
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual(
    (await parse(elfDependencyFixture({ gnuHash: true }))).imports,
  );
});

it("falls back to DT_GNU_HASH when SHT_GNU_HASH is truncated", async () => {
  const intact = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
    }),
  );
  const report = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
      oversizedSection: ".dynsym",
      sectionSizes: { ".gnu.hash": 16 },
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual(intact.imports);
  expect(
    report.issues.some((issue) => issue.code === "table_unavailable"),
  ).toBe(false);
});

it("reports .gnu.hash past EOF and falls back to DT_GNU_HASH", async () => {
  const intact = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
    }),
  );
  const withDynamic = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
      oversizedSection: ".dynsym",
      sectionSizes: { ".gnu.hash": 100_000 },
    }),
  );
  expect(withDynamic.coverage.status).toBe("partial");
  expect(withDynamic.imports).toEqual(intact.imports);
  expect(withDynamic.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message:
        ".gnu.hash section header declares bytes past the end of the file",
    }),
  );

  const withoutDynamic = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
      oversizedSection: ".dynsym",
      displacedSection: ".gnu.hash",
      omitGnuHashTag: true,
    }),
  );
  expect(withoutDynamic.coverage.status).toBe("partial");
  expect(withoutDynamic.imports).toEqual([]);
  expect(withoutDynamic.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message:
        ".gnu.hash section header declares bytes past the end of the file",
    }),
  );
  expect(withoutDynamic.issues).toContainEqual(
    expect.objectContaining({
      code: "table_unavailable",
      message: expect.stringContaining("Dynamic symbol count"),
    }),
  );
});

it("reads symbol count from an in-file SHT_GNU_HASH section when DT_GNU_HASH is absent", async () => {
  const intact = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
    }),
  );
  const report = await parse(
    elfDependencyFixture({
      omitHash: true,
      gnuHash: true,
      gnuHashSection: true,
      omitGnuHashTag: true,
      oversizedSection: ".dynsym",
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports).toEqual(intact.imports);
  expect(
    report.issues.some((issue) => issue.message.includes(".gnu.hash")),
  ).toBe(false);
});

it.each([32, 64] as const)(
  "keeps ELF%i imports inside aligned and unaligned short dynamic symbol sections",
  async (bits) => {
    const prefix = (await parse(elfDependencyFixture({ bits }))).imports.slice(
      0,
      2,
    );
    for (const tail of [0, 1]) {
      const sectionBytes = 3 * (bits === 64 ? 24 : 16) + tail;
      const report = await parse(
        elfDependencyFixture({
          bits,
          sectionSizes: { ".dynsym": sectionBytes },
        }),
      );
      expect(report.coverage.status, `trailing bytes: ${tail}`).toBe("partial");
      expect(report.imports).toEqual(prefix);
      expect(report.issues).toContainEqual(
        expect.objectContaining({
          code: "malformed_entry",
          message: expect.stringContaining("dynamic symbol count"),
        }),
      );
    }
  },
);

it("keeps DT_HASH authoritative over an aligned extra symbol row", async () => {
  const inspect = (symbols: number) => {
    const bytes = elfDependencyFixture({
      sectionSizes: { ".dynsym": symbols * 24 },
    });
    const { programHeaders } = elf64ProgramHeaders(bytes);
    const strings = elf64DynamicTags(bytes, programHeaders).get(5n);
    if (strings === undefined) throw new Error("Expected DT_STRTAB");
    bytes.writeUInt16LE(0, Number(strings) + 6);
    return parse(bytes);
  };
  const report = await inspect(7);
  expect(report.imports).toEqual((await inspect(6)).imports);
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message: expect.stringContaining("past the DT_HASH dynamic symbol count"),
    }),
  );
});

it.each([32, 64] as const)(
  "strides ELF%i symbols by the class width when .dynsym sh_entsize disagrees",
  async (bits) => {
    const bytes = elfDependencyFixture({
      bits,
      omitSymentTag: true,
      sectionEntrySizes: { ".dynsym": bits === 64 ? 48 : 32 },
    });
    const report = await parse(bytes);
    expect(report.coverage.status).toBe("partial");
    expect(report.imports).toEqual(
      (await parse(elfDependencyFixture({ bits }))).imports,
    );
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "malformed_entry",
        location: `0x${sectionOffset(bytes, bits, SHT_DYNSYM).toString(16)}`,
      }),
    );
  },
);

const SHT_DYNSYM = 0xb;
const SHT_GNU_VERSYM = 0x6fffffff;

const sectionOffset = (bytes: Buffer, bits: 32 | 64, type: number): number => {
  const wide = bits === 64;
  const shoff = wide
    ? Number(bytes.readBigUInt64LE(0x28))
    : bytes.readUInt32LE(0x20);
  const width = bytes.readUInt16LE(wide ? 0x3a : 0x2e);
  const count = bytes.readUInt16LE(wide ? 0x3c : 0x30);
  for (let index = 0; index < count; index += 1) {
    const header = shoff + index * width;
    if (bytes.readUInt32LE(header + 4) !== type) continue;
    return wide
      ? Number(bytes.readBigUInt64LE(header + 24))
      : bytes.readUInt32LE(header + 16);
  }
  throw new Error(`fixture has no section of type 0x${type.toString(16)}`);
};

it.each([32, 64] as const)(
  "keeps ELF%i versions for the whole slots of a short .gnu.version table",
  async (bits) => {
    const bytes = elfDependencyFixture({
      bits,
      sectionSizes: { ".gnu.version": 6 },
    });
    const report = await parse(bytes);
    const complete = (await parse(elfDependencyFixture({ bits }))).imports;
    expect(report.coverage.status).toBe("partial");
    expect(report.imports.slice(0, 2)).toEqual(complete.slice(0, 2));
    expect(report.imports[0]?.version).not.toBeNull();
    expect(report.imports[1]?.version).not.toBeNull();
    expect(report.imports.slice(2).map((row) => row.version)).toEqual(
      complete.slice(2).map(() => null),
    );
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "table_unavailable",
        location: `0x${sectionOffset(bytes, bits, SHT_GNU_VERSYM).toString(16)}`,
      }),
    );
  },
);

it("keeps readable names and marks truncated dynstr coverage partial", async () => {
  const report = await parse(elfDependencyFixture({ truncateDynstr: true }));
  expect(report.coverage.status).toBe("partial");
  expect(report.issues.some((issue) => issue.code === "name_unreadable")).toBe(
    true,
  );
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
});

it("keeps readable results when an ELF64 name offset exceeds 32 bits", async () => {
  const report = await parse(
    elfDependencyFixture({ bits: 64, wideNameOffset: 0x100000000 }),
  );
  expect(report.needed[0]).toMatchObject({
    name: null,
    name_offset: 0x100000000,
  });
  expect(report.dynamic?.soname).toMatchObject({
    name: null,
    name_offset: 0x100000000,
  });
  expect(report.needed.slice(1).map((entry) => entry.name)).toEqual(
    defaultNeeded.slice(1),
  );
});

it("distinguishes SONAME termination at the scan boundary from a bare table end", async () => {
  const base = { runpath: null, imports: [], verneed: [], verdef: [] };
  const terminated = await parse(
    elfDependencyFixture({ ...base, soname: "s".repeat(65535) }),
  );
  expect(terminated.dynamic.soname?.name).toHaveLength(65535);
  expect(terminated.coverage.status).toBe("complete");
  const unterminated = await parse(
    elfDependencyFixture({
      ...base,
      soname: "s".repeat(65536),
      truncateDynstr: true,
    }),
  );
  expect(unterminated.dynamic.soname?.name).toBeNull();
  expect(unterminated.coverage.status).toBe("partial");
  expect(unterminated.issues).toContainEqual({
    location: "DT_SONAME",
    code: "name_unreadable",
    message: "DT_SONAME string is unterminated in the dynamic string table",
  });
});

it("rejects duplicate unique dynamic tags", async () => {
  await expect(
    parse(elfDependencyFixture({ duplicateSoname: true })),
  ).rejects.toThrow(/Duplicate dynamic tag/u);
});

it("keeps ELF64 flag bits above the low 32", async () => {
  const report = await parse(
    elfDependencyFixture({ flags: 0x100000008, flags1: 0x200000001 }),
  );
  expect(report.dynamic).toMatchObject({
    flags: { raw: 0x100000008, names: ["BIND_NOW"], unrecognized: 0x100000000 },
    flags_1: { raw: 0x200000001, names: ["NOW"], unrecognized: 0x200000000 },
  });
});

it("refuses a flag word past the safe integer range rather than cutting it", async () => {
  await expect(parse(elfDependencyFixture({ flags: 2 ** 60 }))).rejects.toThrow(
    /not representable/u,
  );
});

const elf64ProgramHeader = (bytes: Buffer, type: number): number => {
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  for (let index = 0; index < bytes.readUInt16LE(56); index += 1) {
    const base = phoff + index * phentsize;
    if (bytes.readUInt32LE(base) === type) return base;
  }
  throw new Error(`Fixture has no program header of type ${type}`);
};

const readFromSource = (
  bytes: Buffer,
  readRange?: PrefixedByteSource["readRange"],
  onYield: () => Promise<void> = async () => {},
) =>
  parseElfDependenciesFromHandle(
    elfFixtureByteSource(bytes, 64, readRange),
    { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
    inspectElfDependenciesInputSchema.parse({ path: artifactPath }),
    onYield,
  );

it.each(["sections", "programs"] as const)(
  "bounds extended %s header reads and yields before completing the table",
  async (kind) => {
    const bytes = withElfExtendedNumbering(elfDependencyFixture(), kind);
    const tableOffset = Number(
      bytes.readBigUInt64LE(kind === "sections" ? 40 : 32),
    );
    const reads: number[] = [];
    let headerBytes = 0;
    let firstPauseBytes: number | undefined;
    const report = await readFromSource(
      bytes,
      async (offset, length) => {
        reads.push(length);
        if (offset >= tableOffset) headerBytes += length;
        return bytes.subarray(offset, offset + length);
      },
      async () => {
        firstPauseBytes ??= headerBytes;
      },
    );
    expect(report.needed.map(({ name }) => name)).toEqual(defaultNeeded);
    expect(Math.max(...reads)).toBeLessThanOrEqual(64 * 1024);
    expect(firstPauseBytes).toBeGreaterThan(0);
    expect(firstPauseBytes).toBeLessThan(headerBytes);
    const cancelled = new Error("cancel extended header traversal");
    await expect(
      readFromSource(bytes, undefined, async () => {
        throw cancelled;
      }),
    ).rejects.toBe(cancelled);
  },
);

it("resolves a dynamic string-table link by its original distant section index", async () => {
  const original = elfDependencyFixture();
  const bytes = withElfExtendedNumbering(original, "sections");
  const table = Number(bytes.readBigUInt64LE(40));
  const width = bytes.readUInt16LE(58);
  const count = Number(bytes.readBigUInt64LE(table + 32));
  const originalCount = original.readUInt16LE(60);
  let symbols = -1;
  for (let index = 0; index < originalCount; index += 1)
    if (bytes.readUInt32LE(table + index * width + 4) === 11) symbols = index;
  expect(symbols).toBeGreaterThan(0);
  const symbolHeader = table + symbols * width;
  const strings = bytes.readUInt32LE(symbolHeader + 40);
  bytes.copy(
    bytes,
    table + (count - 1) * width,
    table + strings * width,
    table + (strings + 1) * width,
  );
  bytes.fill(0, table + strings * width, table + (strings + 1) * width);
  bytes.writeUInt32LE(count - 1, symbolHeader + 40);
  const control = await parse(original);
  const report = await parse(bytes);
  expect({ ...report, artifact: control.artifact }).toEqual(control);
});

it("validates a declared ELF header larger than the fixed prefix against the file", async () => {
  const original = elfDependencyFixture({
    bits: 64,
    little: true,
    stripped: true,
  });
  const tableOffset = Number(original.readBigUInt64LE(32));
  const tableBytes = original.readUInt16LE(54) * original.readUInt16LE(56);
  const bytes = Buffer.concat([
    original,
    original.subarray(tableOffset, tableOffset + tableBytes),
  ]);
  bytes.fill(0, 64, 128);
  bytes.writeUInt16LE(128, 52);
  bytes.writeBigUInt64LE(BigInt(original.length), 32);
  const report = await readFromSource(bytes);
  expect(report.needed.map(({ name }) => name)).toEqual(defaultNeeded);
  const dynamic = elf64ProgramHeader(bytes, 2);
  expect(report).toMatchObject({
    artifact: { bytes: bytes.length },
    format: "elf64",
    dynamic: {
      status: "present",
      location: {
        offset: Number(bytes.readBigUInt64LE(dynamic + 8)),
        bytes: Number(bytes.readBigUInt64LE(dynamic + 32)),
      },
    },
  });
});

it("reuses the cached string window for adjacent short names", async () => {
  const needed = Array.from(
    { length: 320 },
    (_, index) => `libsample-${String(index)}.so`,
  );
  const bytes = elfDependencyFixture({
    bits: 64,
    little: true,
    stripped: true,
    needed,
    interpreter: null,
  });
  const dynamic = Number(
    bytes.readBigUInt64LE(elf64ProgramHeader(bytes, 2) + 8),
  );
  let tableAt = 0;
  let tableSize = 0;
  for (let entry = dynamic; bytes.readBigUInt64LE(entry) !== 0n; entry += 16) {
    const tag = bytes.readBigUInt64LE(entry);
    if (tag === 5n) tableAt = Number(bytes.readBigUInt64LE(entry + 8));
    if (tag === 10n) tableSize = Number(bytes.readBigUInt64LE(entry + 8));
  }
  expect(tableSize).toBeGreaterThan(4096);
  let tableReads = 0;
  const report = await readFromSource(bytes, async (offset, length) => {
    if (offset >= tableAt && offset < tableAt + tableSize) tableReads++;
    return bytes.subarray(offset, offset + length);
  });
  expect(report.needed.map(({ name }) => name)).toEqual(needed);
  expect(report.coverage.examined_needed).toBe(needed.length);
  expect(tableReads).toBeGreaterThan(0);
  expect(tableReads).toBeLessThanOrEqual(4);
});

it("bounds reads of large dynamic string and interpreter extents", async () => {
  const longName = "x".repeat(2 * 65536);
  const bytes = elfDependencyFixture({
    bits: 64,
    little: true,
    stripped: true,
    needed: ["libshort.so", longName],
    interpreter: longName,
  });
  const reads: number[] = [];
  const report = await readFromSource(bytes, async (offset, length) => {
    expect(length).toBeLessThanOrEqual(65536);
    reads.push(length);
    return bytes.subarray(offset, offset + length);
  });
  expect(report.coverage.status).toBe("partial");
  expect(reads).toContain(65536);
  expect(report.needed.map(({ name }) => name)).toEqual(["libshort.so", null]);
  expect(report.interpreter).toMatchObject({
    status: "unreadable",
    location: { bytes: longName.length + 1 },
  });
});

it.each([0x1_0000_0000n, 0x1_0000_0001n])(
  "does not match ELF64 tag %s against a known 32-bit tag",
  async (tag) => {
    const bytes = elfDependencyFixture({ bits: 64, little: true });
    const program = elf64ProgramHeader(bytes, 2);
    const dynamic = Number(bytes.readBigUInt64LE(program + 8));
    expect(bytes.readBigUInt64LE(dynamic)).toBe(1n);
    bytes.writeBigUInt64LE(tag, dynamic);
    expect((await parse(bytes)).needed.map((entry) => entry.name)).toEqual(
      defaultNeeded.slice(1),
    );
  },
);

it("keeps the inventory when PT_INTERP points outside the file", async () => {
  const bytes = elfDependencyFixture({ bits: 64, little: true });
  const program = elf64ProgramHeader(bytes, 3);
  bytes.writeBigUInt64LE(BigInt(bytes.length + 16), program + 8);
  const report = await parse(bytes);
  expect(report.interpreter).toEqual({
    status: "unreadable",
    path: null,
    location: null,
  });
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "table_unavailable",
      location: `0x${(bytes.length + 16).toString(16)}`,
    }),
  );
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
});

const longInterpreter = (
  length: number,
  terminated: boolean,
): { readonly bytes: Buffer; readonly offset: number } => {
  const template = elfDependencyFixture({ bits: 64, little: true });
  const program = elf64ProgramHeader(template, 3);
  const offset = template.length;
  const bytes = Buffer.concat([template, Buffer.alloc(length, 1)]);
  if (terminated) bytes[bytes.length - 1] = 0;
  bytes.writeBigUInt64LE(BigInt(offset), program + 8);
  bytes.writeBigUInt64LE(BigInt(length), program + 32);
  return { bytes, offset };
};

it.each([
  ["no terminator", false],
  ["a terminator past the scan limit", true],
] as const)(
  "keeps the inventory when a PT_INTERP path has %s",
  async (_label, terminated) => {
    const { bytes, offset } = longInterpreter(65537, terminated);
    const report = await parse(bytes);
    expect(report.interpreter).toEqual({
      status: "unreadable",
      path: null,
      location: { offset, bytes: 65537 },
    });
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: "name_unreadable",
        location: `0x${offset.toString(16)}`,
      }),
    );
    expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
  },
);

it("reports a PT_INTERP segment that fits the scan limit as unterminated", async () => {
  const { bytes, offset } = longInterpreter(65536, false);
  const report = await parse(bytes);
  expect(report.interpreter).toEqual({
    status: "unreadable",
    path: null,
    location: { offset, bytes: 65536 },
  });
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "name_unreadable",
      location: `0x${offset.toString(16)}`,
    }),
  );
});

it("reports a PT_INTERP path that ends at the last scanned byte", async () => {
  const report = await parse(longInterpreter(65536, true).bytes);
  expect(report.interpreter.status).toBe("present");
  expect(report.interpreter.path).toHaveLength(65535);
});

it("marks an empty PT_INTERP path unreadable with partial coverage", async () => {
  const report = await parse(elfDependencyFixture({ interpreter: "" }));
  expect(report.interpreter.status).toBe("unreadable");
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({ code: "name_unreadable" }),
  );
});

it("joins import versions only with one complete owning library and name", async () => {
  const report = await parse(
    elfDependencyFixture({
      verneed: [
        {
          file: "liba.so.1",
          versions: [
            { name: "A_1.0", index: 2 },
            { name: "", index: 4 },
            { name: "A_5.0", index: 5 },
          ],
        },
        {
          file: "",
          versions: [
            { name: "B_3.0", index: 3 },
            { name: "", index: 6 },
          ],
        },
        {
          file: "libc.so.1",
          versions: [
            { name: "C_5.0", index: 5 },
            { name: "C_6.0", index: 6 },
          ],
        },
      ],
      imports: [2, 3, 4, 5, 6].map((version) => ({
        name: `sym_${version}`,
        version,
      })),
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.imports.map(({ version }) => version)).toEqual(
    [
      [2, "A_1.0", "liba.so.1", "resolved"],
      [3, "B_3.0", null, "unknown"],
      [4, null, "liba.so.1", "unknown"],
      [5, null, null, "unknown"],
      [6, null, null, "unknown"],
    ].map(([index, name, file, status]) => ({
      index,
      name,
      file,
      status,
      hidden: false,
    })),
  );
  expect(report.version_requirements.files[1]).toMatchObject({
    file: null,
    versions: [
      { index: 3, name: "B_3.0" },
      { index: 6, name: null },
    ],
  });
  expect(
    report.issues.filter(({ code }) => code === "version_unresolved"),
  ).toEqual(
    [5, 6].map((index) =>
      expect.objectContaining({
        message: expect.stringContaining(
          `assign version index ${index} more than once`,
        ),
      }),
    ),
  );
});

it("charges every retained reference to one repeated dynamic string", async () => {
  const name = `sym_${"x".repeat(60000)}`;
  const bytes = elfDependencyFixture({
    imports: Array.from({ length: 64 }, () => ({ name })),
    verneed: [],
    verdef: [],
  });
  const result = parse(bytes);
  await expect(result).rejects.toBeInstanceOf(ParseFailureError);
  await expect(result).rejects.toMatchObject({
    failure: {
      kind: "limit",
      format: "elf-dependencies",
      detail: expect.stringContaining("fixed by the admitted image length"),
      limit: { name: "retained_text_bytes", maximum: bytes.length },
    },
  });
});

it("keeps DT_STRTAB names when the linked .dynstr section names other bytes", async () => {
  const bytes = elfDependencyFixture({});
  const shoff = Number(bytes.readBigUInt64LE(0x28));
  const width = bytes.readUInt16LE(0x3a);
  const count = bytes.readUInt16LE(0x3c);
  const names = bytes.readUInt16LE(0x3e);
  const header = (index: number) => shoff + index * width;
  const dynsym = Array.from({ length: count }, (_, index) => index).find(
    (index) => bytes.readUInt32LE(header(index) + 4) === 11,
  );
  if (dynsym === undefined) throw new Error("fixture has no .dynsym");
  const dynstr = bytes.readUInt32LE(header(dynsym) + 40);
  bytes.writeBigUInt64LE(
    bytes.readBigUInt64LE(header(names) + 24),
    header(dynstr) + 24,
  );
  const report = await parse(bytes);
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
  expect(report.dynamic.soname?.name).toBe("libdemo.so.1");
  expect(report.coverage.status).toBe("partial");
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message: expect.stringContaining(".dynstr section header disagrees"),
    }),
  );
});

const relocateElf64 = (bytes: Buffer, base: bigint): Buffer => {
  const moved = Buffer.from(bytes);
  const addressTags = new Set([
    4n,
    5n,
    6n,
    0x6ffffef5n,
    0x6ffffff0n,
    0x6ffffffcn,
    0x6ffffffen,
  ]);
  const phoff = Number(moved.readBigUInt64LE(32));
  const phent = moved.readUInt16LE(54);
  const phnum = moved.readUInt16LE(56);
  for (let index = 0; index < phnum; index += 1) {
    const at = phoff + index * phent;
    const type = moved.readUInt32LE(at);
    if (type === 1)
      for (const field of [16, 24])
        moved.writeBigUInt64LE(
          moved.readBigUInt64LE(at + field) + base,
          at + field,
        );
    if (type !== 2) continue;
    const start = Number(moved.readBigUInt64LE(at + 8));
    const end = start + Number(moved.readBigUInt64LE(at + 32));
    for (let entry = start; entry + 16 <= end; entry += 16)
      if (addressTags.has(moved.readBigUInt64LE(entry)))
        moved.writeBigUInt64LE(
          moved.readBigUInt64LE(entry + 8) + base,
          entry + 8,
        );
  }
  return moved;
};

it("maps ELF64 table addresses above Number.MAX_SAFE_INTEGER through PT_LOAD", async () => {
  const image = elfDependencyFixture({
    bits: 64,
    little: true,
    stripped: true,
  });
  const high = relocateElf64(image, 0xffffffff00000000n);
  const report = await parse(high);
  expect(report).toEqual(await parse(image));
  expect(report.needed.map((entry) => entry.name)).toEqual(defaultNeeded);
  expect(report.imports.length).toBeGreaterThan(0);
});

it("uses the dynamic declaration when two section headers share a dynamic type", async () => {
  const bytes = Buffer.from(elfDependencyFixture({ bits: 64, little: true }));
  const shoff = Number(bytes.readBigUInt64LE(0x28));
  const shentsize = bytes.readUInt16LE(0x3a);
  const shnum = bytes.readUInt16LE(0x3c);
  const types = Array.from({ length: shnum }, (_, index) =>
    bytes.readUInt32LE(shoff + index * shentsize + 4),
  );
  const dynsymCount = types.filter((type) => type === 11).length;
  expect(dynsymCount).toBe(1);
  const strtab = types.indexOf(3);
  bytes.writeUInt32LE(11, shoff + strtab * shentsize + 4);
  const report = await parse(bytes);
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      code: "malformed_entry",
      message:
        "More than one .dynsym section header; using the dynamic declaration",
    }),
  );
  expect(report.imports.length).toBeGreaterThan(0);
});

it("waits for the scheduling owner at GNU hash checkpoints", async () => {
  const bytes = elfDependencyFixture({
    stripped: true,
    omitHash: true,
    gnuHash: true,
  });
  const checkpoint = createDeferred<void>();
  const release = createDeferred<void>();
  let reads = 0;
  let checkpoints = 0;
  const result = readFromSource(
    bytes,
    async (offset, length) => {
      reads += 1;
      return bytes.subarray(offset, offset + length);
    },
    () => {
      checkpoints += 1;
      checkpoint.resolve();
      return release.promise;
    },
  );
  try {
    await awaitAcknowledgement(
      checkpoint.promise,
      result,
      "GNU hash checkpoint",
    );
    const pausedReads = reads;
    await expect(Promise.race([result, setImmediate("waiting")])).resolves.toBe(
      "waiting",
    );
    expect(reads).toBe(pausedReads);
    expect(checkpoints).toBe(1);
    release.resolve();
    expect((await result).imports).toHaveLength(5);
  } finally {
    release.resolve();
    await result.catch(() => undefined);
  }
});

it("binds the GNU hash allowance to max_dynamic_symbols and omits required on a chain lower bound", async () => {
  const bytes = elfDependencyFixture({
    omitHash: true,
    gnuHash: true,
    sectionSizes: { ".dynsym": 1 },
  });
  const dynamic = sectionOffset(bytes, 64, 6);
  let hash: number | undefined;
  for (let offset = dynamic; offset + 16 <= bytes.length; offset += 16) {
    const tag = bytes.readBigUInt64LE(offset);
    if (tag === 0x6ffffef5n) {
      hash = Number(bytes.readBigUInt64LE(offset + 8));
      break;
    }
    if (tag === 0n) break;
  }
  if (hash === undefined)
    throw new Error("Fixture has no GNU hash declaration");
  const chainBytes = Buffer.from(bytes);
  await expect(
    parse(chainBytes, { max_dynamic_symbols: 2 }),
  ).rejects.toMatchObject({
    failure: {
      kind: "limit",
      limit: { name: "gnu_hash_entries", maximum: 2 },
    },
  });
  try {
    await parse(chainBytes, { max_dynamic_symbols: 2 });
    throw new Error("Expected GNU hash chain limit");
  } catch (cause) {
    expect(cause).toBeInstanceOf(ParseFailureError);
    expect(
      (cause as ParseFailureError<"limit">).failure.limit.required,
    ).toBeUndefined();
  }
  const largeDefined = elfDependencyFixture({
    stripped: true,
    omitHash: true,
    gnuHash: true,
    imports: [{ name: "printf", version: 1 }],
    definedSymbols: 70_000,
    verneed: [],
    verdef: [],
  });
  const report = await parse(largeDefined);
  expect(report.coverage.status).toBe("complete");
  expect(report.imports.map(({ name }) => name)).toEqual(["printf"]);
  bytes.writeUInt32LE(MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS + 1, hash + 4);
  await expect(parse(bytes)).rejects.toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "limit",
        limit: {
          name: "gnu_hash_entries",
          maximum: 262144,
          required: MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS + 1,
        },
      }),
    }),
  );
  await expect(
    parse(bytes, {
      max_dynamic_symbols: MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS,
    }),
  ).rejects.toThrowError(
    expect.objectContaining({
      failure: expect.objectContaining({
        kind: "limit",
        limit: {
          name: "gnu_hash_entries",
          maximum: MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS,
          required: MAX_INSPECT_ELF_DEPENDENCY_DYNAMIC_SYMBOLS + 1,
        },
      }),
    }),
  );
});

it("yields cooperatively while iterating large .dynsym and DT_NEEDED tables", async () => {
  const bytes = elfDependencyFixture({
    imports: Array.from({ length: 4100 }, (_, i) => ({ name: `s${i}` })),
    verneed: [],
    verdef: [],
  });
  let yields = 0;
  const report = await readFromSource(bytes, undefined, async () => {
    yields += 1;
  });
  expect(report.imports).toHaveLength(4100);
  expect(yields).toBeGreaterThanOrEqual(1);

  const neededBytes = elfDependencyFixture({
    needed: Array.from({ length: 4200 }, () => "libc.so.6"),
    imports: [],
    verneed: [],
    verdef: [],
  });
  let neededYields = 0;
  const neededReport = await parseElfDependenciesFromHandle(
    elfFixtureByteSource(neededBytes),
    {
      path: artifactPath,
      sha256: "ab".repeat(32),
      bytes: neededBytes.length,
    },
    inspectElfDependenciesInputSchema.parse({
      path: artifactPath,
      max_needed: 4200,
    }),
    async () => {
      neededYields += 1;
    },
  );
  expect(neededReport.needed).toHaveLength(4200);
  expect(neededYields).toBeGreaterThanOrEqual(2);
});

it.each([
  [2, 32],
  [18, 32],
  [43, 64],
] as const)(
  "does not count SPARC register declarations as imports on machine %s",
  async (machine, bits) => {
    const report = await parse(
      elfDependencyFixture({
        bits,
        little: false,
        machine,
        imports: [
          { name: "printf", version: 1 },
          { name: "", type: 13, version: 0 },
        ],
      }),
    );
    expect(report.imports.map(({ name }) => name)).toEqual(["printf"]);
    expect(report.coverage).toMatchObject({
      status: "complete",
      examined_imports: 1,
    });
    expect(report.issues).toEqual([]);
  },
);

it("keeps processor-specific symbol type 13 as an import outside SPARC", async () => {
  const report = await parse(
    elfDependencyFixture({
      bits: 64,
      little: true,
      imports: [
        { name: "printf", version: 1 },
        { name: "", type: 13, version: 0 },
      ],
    }),
  );
  expect(report.imports.map(({ name, type }) => [name, type])).toEqual([
    ["printf", "function"],
    [null, "other"],
  ]);
  expect(report.coverage.status).toBe("partial");
});

it("marks version tables unreadable and coverage partial when DT_VERNEEDNUM or DT_VERDEFNUM has no table", async () => {
  const unversionedImports = [{ name: "abort", version: 1 }];
  const missingVerneed = await parse(
    elfDependencyFixture({
      stripped: true,
      omitVerneedTag: true,
      verdef: [],
      imports: unversionedImports,
    }),
  );
  expect(missingVerneed.version_requirements).toEqual({
    status: "unreadable",
    location: null,
    files: [],
  });
  expect(missingVerneed.version_definitions).toEqual({
    status: "absent",
    location: null,
    names: [],
  });
  expect(missingVerneed.coverage.status).toBe("partial");
  expect(missingVerneed.issues).toEqual([
    expect.objectContaining({
      code: "table_unavailable",
      location: `0x${missingVerneed.dynamic.location!.offset.toString(16)}`,
      message: expect.stringContaining("DT_VERNEEDNUM"),
    }),
  ]);

  const missingVerdef = await parse(
    elfDependencyFixture({
      stripped: true,
      omitVerdefTag: true,
      verneed: [],
      imports: unversionedImports,
    }),
  );
  expect(missingVerdef.version_definitions).toEqual({
    status: "unreadable",
    location: null,
    names: [],
  });
  expect(missingVerdef.version_requirements).toEqual({
    status: "absent",
    location: null,
    files: [],
  });
  expect(missingVerdef.coverage.status).toBe("partial");
  expect(missingVerdef.issues).toEqual([
    expect.objectContaining({
      code: "table_unavailable",
      location: `0x${missingVerdef.dynamic.location!.offset.toString(16)}`,
      message: expect.stringContaining("DT_VERDEFNUM"),
    }),
  ]);

  const zeroCounts = await parse(
    elfDependencyFixture({
      stripped: true,
      verneed: [],
      verdef: [],
      verneedCount: 0,
      verdefCount: 0,
      imports: unversionedImports,
    }),
  );
  expect(zeroCounts.version_requirements.status).toBe("absent");
  expect(zeroCounts.version_definitions.status).toBe("absent");
  expect(zeroCounts.issues).toEqual([]);
  expect(zeroCounts.coverage.status).toBe("complete");

  const sectionBacked = await parse(
    elfDependencyFixture({
      stripped: false,
      omitVerneedTag: true,
      omitVerdefTag: true,
      imports: unversionedImports,
    }),
  );
  expect(sectionBacked.version_requirements.status).toBe("present");
  expect(sectionBacked.version_definitions.status).toBe("present");
  expect(sectionBacked.issues).toEqual([]);
  expect(sectionBacked.coverage.status).toBe("complete");
});

const keepOnlyDebugSections = (
  original: Buffer,
  bits: 32 | 64,
): { readonly bytes: Buffer; readonly dynamicBytes: number } => {
  const bytes = Buffer.from(original);
  const wide = bits === 64;
  const word = (at: number): number =>
    wide ? Number(bytes.readBigUInt64LE(at)) : bytes.readUInt32LE(at);
  const programs = word(wide ? 32 : 28);
  const programWidth = bytes.readUInt16LE(wide ? 54 : 42);
  const programCount = bytes.readUInt16LE(wide ? 56 : 44);
  const sections = word(wide ? 40 : 32);
  const sectionWidth = bytes.readUInt16LE(wide ? 58 : 46);
  const sectionCount = bytes.readUInt16LE(wide ? 60 : 48);
  let dynamicBytes = 0;
  for (let index = 0; index < programCount; index += 1) {
    const at = programs + index * programWidth;
    const fileSize = at + (wide ? 32 : 16);
    if (bytes.readUInt32LE(at) === 2) dynamicBytes = word(fileSize);
    bytes.fill(0, fileSize, fileSize + (wide ? 8 : 4));
  }
  for (let index = 1; index < sectionCount; index += 1) {
    const at = sections + index * sectionWidth;
    if ((word(at + 8) & 2) !== 0) bytes.writeUInt32LE(8, at + 4);
  }
  return { bytes, dynamicBytes };
};

it.each([32, 64] as const)(
  "reports ELF%i version tables as unreadable when a separate debug file keeps no dynamic bytes",
  async (bits) => {
    const original = elfDependencyFixture({ bits, interpreter: null });
    const control = await parse(original);
    expect(control.version_requirements.status).toBe("present");
    expect(control.version_definitions.status).toBe("present");

    const { bytes, dynamicBytes } = keepOnlyDebugSections(original, bits);
    const report = await parse(bytes);
    expect(report.version_requirements).toEqual({
      status: "unreadable",
      location: null,
      files: [],
    });
    expect(report.version_definitions).toEqual({
      status: "unreadable",
      location: null,
      names: [],
    });
    expect(report.coverage.status).toBe("partial");
    expect(report.issues).toEqual([
      {
        code: "table_unavailable",
        location: `0x${report.dynamic.location!.offset.toString(16)}`,
        message: `PT_DYNAMIC declares ${String(dynamicBytes)} bytes in memory but none in this file, as in a separate debug file. Inspect the original binary for its dependencies`,
      },
      expect.objectContaining({
        code: "table_unavailable",
        message: expect.stringContaining("Dynamic symbol count"),
      }),
    ]);
  },
);

it("reports version tables as unreadable when the dynamic table ends before DT_NULL", async () => {
  const options = {
    stripped: true,
    verneed: [],
    verdef: [],
    imports: [{ name: "abort", version: 1 }],
  };
  const complete = await parse(elfDependencyFixture(options));
  expect(complete.version_requirements.status).toBe("absent");
  expect(complete.version_definitions.status).toBe("absent");

  const cut = await parse(
    elfDependencyFixture({ ...options, dynamicTailBytes: -16 }),
  );
  expect(cut.needed).toEqual(complete.needed);
  expect(cut.version_requirements.status).toBe("unreadable");
  expect(cut.version_definitions.status).toBe("unreadable");
  expect(cut.issues).toEqual([
    expect.objectContaining({
      code: "malformed_entry",
      message: "Dynamic segment is not terminated by DT_NULL",
    }),
  ]);
});

it("marks coverage partial when a hash table declares dynamic symbols without DT_SYMTAB or SHT_DYNSYM", async () => {
  for (const options of [
    { stripped: true, omitSymtabTag: true },
    { stripped: true, omitHash: true, gnuHash: true, omitSymtabTag: true },
  ]) {
    const report = await parse(
      elfDependencyFixture({
        ...options,
        imports: [{ name: "abort", version: 1 }],
      }),
    );
    expect(report.imports).toEqual([]);
    expect(report.coverage).toMatchObject({
      status: "partial",
      examined_imports: 0,
    });
    expect(report.issues).toEqual([
      expect.objectContaining({
        code: "table_unavailable",
        location: `0x${report.dynamic.location!.offset.toString(16)}`,
        message:
          "Dynamic symbol table could not be located from section headers or DT_SYMTAB",
      }),
    ]);
  }
});

it("refuses an incomplete PT_DYNAMIC source range before decoding dependencies", async () => {
  const bytes = elfDependencyFixture();
  const start = Number(bytes.readBigUInt64LE(elf64ProgramHeader(bytes, 2) + 8));
  await expect(
    readFromSource(bytes, async (offset, length) =>
      bytes.subarray(offset, offset + length - (offset === start ? 1 : 0)),
    ),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});
