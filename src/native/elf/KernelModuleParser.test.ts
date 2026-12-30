import { createHash, type Hash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { yieldArtifactRead } from "../../resources/index.js";
import {
  inspectKernelModuleInputSchema,
  kernelModuleSchema,
  MODULE_SIGNATURE_MAGIC,
} from "../../domain/native/kernelModule.js";
import {
  compressedKernelModuleContainer,
  crc32Array,
  extendedVersionSections,
  kernelModuleFixture,
  modversionEntry,
  relativeModversions,
  moduleSignatureTrailer,
} from "./KernelModule.fixture.js";
import { parseKernelModuleFromHandle } from "./KernelModuleParser.js";

const artifactPath = "/artifacts/demo.ko";

const parse = async (
  bytes: Buffer,
  extra: { readonly max_entries?: number } = {},
) =>
  kernelModuleSchema.parse(
    await parseKernelModuleFromHandle(
      {
        size: bytes.length,
        prefix: bytes.subarray(0, 4096),
        readRange: async (offset, length) =>
          bytes.subarray(offset, offset + length),
      },
      {
        path: artifactPath,
        sha256: "ab".repeat(32),
        bytes: bytes.length,
      },
      inspectKernelModuleInputSchema.parse({
        path: artifactPath,
        ...extra,
      }),
    ),
  );

const pkcs7 = Buffer.from("fake-pkcs7-bytes", "latin1");
const pkcs7Sha256 = createHash("sha256").update(pkcs7).digest("hex");

it("preserves parameter duplicates, embedded equals, and original entry bytes", async () => {
  const records = [
    "parm=level:verbosity=a",
    "parmtype=level:int",
    "parm=level:again",
  ];
  const report = await parse(
    kernelModuleFixture({ modinfo: Buffer.from(`${records.join("\0")}\0`) }),
  );
  expect(
    report.modinfo?.entries.map(({ key, value, raw_hex }) => ({
      key,
      value,
      raw_hex,
    })),
  ).toEqual(
    records.map((record) => ({
      key: record.slice(0, record.indexOf("=")),
      value: record.slice(record.indexOf("=") + 1),
      raw_hex: Buffer.from(`${record}\0`).toString("hex"),
    })),
  );
});

it("distinguishes absent metadata from unavailable section names", async () => {
  const absent = await parse(
    kernelModuleFixture({ modinfo: null, versions: null }),
  );
  expect(absent.modinfo?.status).toBe("absent");
  expect(absent.versions?.status).toBe("absent");
  const bytes = kernelModuleFixture();
  bytes.writeUInt16LE(0, 62);
  const unknown = await parse(bytes);
  expect(unknown.modinfo?.status).toBe("unknown");
  expect(unknown.versions?.status).toBe("unknown");
  expect(unknown.coverage.status).toBe("partial");
});

it.each([
  [64, true],
  [64, false],
  [32, true],
  [32, false],
] as const)("reports an ET_REL ELF%s %s module", async (bits, little) => {
  const wideVersions =
    bits === 64
      ? Buffer.concat([
          modversionEntry(0xfedcba9876543210n, "printk", 64, little),
          modversionEntry(0x0100000000000002n, "module_layout", 64, little),
        ])
      : undefined;
  const report = await parse(
    kernelModuleFixture({
      bits,
      little,
      ...(wideVersions === undefined ? {} : { versions: wideVersions }),
    }),
  );
  expect(report).toMatchObject({
    format: bits === 64 ? "elf64" : "elf32",
    byte_order: little ? "little" : "big",
    machine: bits === 64 ? 62 : 20,
    type: 1,
    type_name: "relocatable",
    applicability: "applicable",
    compression: null,
    next_probe: null,
    coverage: { status: "complete", examined_entries: 9 },
  });
  expect(
    report.modinfo?.entries.map((entry) => [entry.key, entry.value]),
  ).toEqual([
    ["license", "GPL"],
    ["vermagic", "5.15.0 SMP mod_unload"],
    ["alias", "pci:v1"],
    ["alias", "pci:v2"],
    ["name", "demo"],
    ["depends", ""],
  ]);
  expect(
    report.modinfo?.entries.every((entry) => entry.status === "observed"),
  ).toBe(true);
  expect(report.versions?.layout).toBe(
    bits === 64 ? "elf64_unsigned_long_name56" : "elf32_unsigned_long_name60",
  );
  expect(
    report.versions?.entries.map((entry) => [entry.crc_hex, entry.name]),
  ).toEqual([
    [bits === 64 ? "fedcba9876543210" : "12345678", "printk"],
    [bits === 64 ? "0100000000000002" : "90abcdef", "module_layout"],
  ]);
  expect(report.this_module).toMatchObject({
    status: "present",
    layout: "unknown",
    location: { bytes: 8 },
  });
  expect(report.ksymtab?.sections.map((section) => section.name)).toEqual([
    "__ksymtab",
  ]);
  expect(report.init_text).toMatchObject({ status: "present", bytes: 4 });
  expect(report.exit_text).toMatchObject({ status: "present", bytes: 1 });
  expect(report.signature).toMatchObject({
    status: "present",
    reason: null,
    pkcs7: {
      location: { bytes: pkcs7.length },
      sha256: pkcs7Sha256,
    },
    info: { algo: 0, hash: 0, id_type: 2, sig_len: pkcs7.length },
  });
});

it.each([
  [".init.text", "init_text", 4],
  [".exit.text", "exit_text", 1],
] as const)(
  "discloses duplicate %s sections while retaining the first size",
  async (name, key, size) => {
    const report = await parse(
      kernelModuleFixture({
        sharedNameSections: { name, count: 1, body: Buffer.from([1, 2, 3]) },
      }),
    );
    expect(report[key]).toMatchObject({ status: "present", bytes: size });
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations).toContain(
      `Multiple ${name} sections are declared; the first is examined.`,
    );
  },
);

it("keeps readable fields and exact defects across a malformed .modinfo stream", async () => {
  const report = await parse(
    kernelModuleFixture({
      modinfo: Buffer.from(
        "license=GPL\0license\0=GPL\0alias=pci:v3",
        "latin1",
      ),
    }),
  );
  expect(report.modinfo?.status).toBe("present");
  expect(
    report.modinfo?.entries.map(({ key, value, status, reason }) => [
      key,
      value,
      status,
      reason,
    ]),
  ).toEqual([
    ["license", "GPL", "observed", null],
    [null, null, "malformed", "modinfo_missing_separator"],
    [null, "GPL", "malformed", "modinfo_empty_key"],
    ["alias", "pci:v3", "malformed", "unterminated_modinfo_entry"],
  ]);
  expect(report.coverage.status).toBe("partial");
});

it("closes __versions when the section size is not a multiple of 64", async () => {
  const report = await parse(
    kernelModuleFixture({ versions: Buffer.alloc(63) }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.versions).toMatchObject({
    status: "malformed",
    entries: [],
    reason: "versions_size_not_multiple",
    layout: "elf64_unsigned_long_name56",
    entry_bytes: 64,
  });
  expect(report.coverage.examined_entries).toBe(
    (report.modinfo?.entries.length ?? 0) +
      (report.ksymtab?.sections.length ?? 0),
  );
});

const UBUNTU_MODULE_LAYOUT_VERSIONS =
  "18000000658385fa6d6f64756c655f6c61796f7574000000000000000000000000";

it("reads the length-prefixed __versions records of an Ubuntu 6.8 module", async () => {
  const report = await parse(
    kernelModuleFixture({
      versions: Buffer.from(UBUNTU_MODULE_LAYOUT_VERSIONS, "hex"),
    }),
  );
  expect(report.coverage.status).toBe("complete");
  expect(report.versions).toMatchObject({
    status: "present",
    layout: "u32_next_u32_crc_name",
    entry_bytes: null,
    reason: null,
    entries: [
      {
        index: 0,
        crc_hex: "fa858365",
        name: "module_layout",
        location: { bytes: 24 },
        status: "observed",
        reason: null,
      },
    ],
  });
});

it.each([
  [64, true],
  [64, false],
  [32, true],
  [32, false],
] as const)(
  "reads variable-length version names in ELF%s with little-endian %s",
  async (bits, little) => {
    const longName = "n".repeat(90);
    const versions = relativeModversions(
      [
        { crc: 0x12345678, name: "printk" },
        { crc: 0x90abcdef, name: longName },
        { crc: 1, name: "abc" },
      ],
      little,
    );
    const report = await parse(kernelModuleFixture({ bits, little, versions }));
    expect(
      report.versions?.entries.map(({ crc_hex, name, location }) => [
        crc_hex,
        name,
        location.offset - (report.versions?.location?.offset ?? 0),
        location.bytes,
      ]),
    ).toEqual([
      ["12345678", "printk", 0, 16],
      ["90abcdef", longName, 16, 100],
      ["00000001", "abc", 116, 12],
    ]);
  },
);

const UBUNTU_S390X_MODULE_LAYOUT_VERSIONS =
  "00000018565f04126d6f64756c655f6c61796f757400000000000000000000000000";

it("reads the two-byte aligned __versions table of an Ubuntu 6.8 s390x module", async () => {
  const report = await parse(
    kernelModuleFixture({
      little: false,
      versions: Buffer.from(
        `${UBUNTU_S390X_MODULE_LAYOUT_VERSIONS}0000`,
        "hex",
      ),
    }),
  );
  expect(report.coverage.status).toBe("complete");
  expect(report.versions).toMatchObject({
    status: "present",
    layout: "u32_next_u32_crc_name",
    entries: [{ crc_hex: "565f0412", name: "module_layout" }],
  });
});

it.each([
  [3, "present"],
  [4, "malformed"],
] as const)(
  "reports variable-length __versions with %i alignment bytes as %s",
  async (padding, status) => {
    const versions = Buffer.concat([
      relativeModversions([{ crc: 1, name: "printk" }], true),
      Buffer.alloc(padding),
    ]);
    const report = await parse(kernelModuleFixture({ versions }));
    expect(report.versions?.status).toBe(status);
  },
);

it("counts variable-length version records against the entry budget", async () => {
  const versions = relativeModversions(
    ["a", "b", "c"].map((name) => ({ crc: 1, name })),
    true,
  );
  const bytes = kernelModuleFixture({ versions });
  const { coverage, versions: read } = await parse(bytes);
  expect(read?.entries).toHaveLength(3);
  await expect(
    parse(bytes, { max_entries: coverage.examined_entries - 1 }),
  ).rejects.toThrow(/budget/u);
});

it("stops at the entry budget before reading later variable-length records", async () => {
  const versions = relativeModversions(
    ["a", "b", "c", "d"].map((name) => ({ crc: 1, name })),
    true,
  );
  versions.writeUInt32LE(13, 36);
  const bytes = kernelModuleFixture({ modinfo: null, versions });
  expect((await parse(bytes)).versions?.status).toBe("malformed");
  await expect(parse(bytes, { max_entries: 2 })).rejects.toThrow(/budget/u);
});

it("omits variable-length version names over the inline text limit", async () => {
  const fits = "a".repeat(4096);
  const versions = relativeModversions(
    [
      { crc: 1, name: fits },
      { crc: 2, name: `${fits}b` },
    ],
    true,
  );
  const report = await parse(kernelModuleFixture({ versions }));
  expect(report.versions?.entries[0]).toMatchObject({ name: fits });
  expect(report.versions?.entries[0]).not.toHaveProperty("omitted");
  expect(report.versions?.entries[1]).toMatchObject({
    crc_hex: "00000002",
    name: null,
    location: { bytes: 4108 },
    status: "observed",
    reason: null,
    omitted: true,
  });
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContainEqual(
    expect.stringContaining("1 __versions name(s) exceed 4096 bytes"),
  );
});

it("yields while scanning variable-length version records", async () => {
  const versions = relativeModversions(
    Array.from({ length: 20_000 }, () => ({ crc: 1, name: "abc" })),
    true,
  );
  const unscanned = Buffer.from(versions);
  unscanned[unscanned.length - 1] = 1;
  const countPauses = async (table: Buffer) => {
    const bytes = kernelModuleFixture({ versions: table });
    let pauses = 0;
    await parseKernelModuleFromHandle(
      {
        size: bytes.length,
        prefix: bytes.subarray(0, 4096),
        readRange: async (offset, length) =>
          bytes.subarray(offset, offset + length),
      },
      { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
      inspectKernelModuleInputSchema.parse({
        path: artifactPath,
        max_entries: 65_536,
      }),
      undefined,
      async () => {
        pauses += 1;
      },
    );
    return pauses;
  };
  expect(await countPauses(versions)).toBe((await countPauses(unscanned)) + 3);
});

it.each([
  ["a next offset past the terminator", 0, 32],
  ["an unaligned next offset", 0, 13],
  ["a next offset inside its own header", 0, 4],
  ["a nonzero terminator CRC", 16 + 4, 1],
  ["a name without a NUL", 12, 0x41414141],
] as const)(
  "closes variable-length __versions with %s",
  async (_name, offset, value) => {
    const versions = relativeModversions([{ crc: 1, name: "printk" }], true);
    versions.writeUInt32LE(value, offset);
    const report = await parse(kernelModuleFixture({ versions }));
    expect(report.versions).toMatchObject({
      status: "malformed",
      reason: "versions_size_not_multiple",
      entries: [],
    });
    expect(report.coverage.status).toBe("partial");
  },
);

it("observes a version name with nonzero padding and rejects a missing NUL", async () => {
  const padded = modversionEntry(0x12345678, "printk", 64, true);
  padded[8 + "printk".length + 1] = 0x7f;
  const unterminated = Buffer.alloc(64, 0x41);
  unterminated.writeBigUInt64LE(0x11n, 0);
  const report = await parse(
    kernelModuleFixture({
      versions: Buffer.concat([padded, unterminated]),
    }),
  );
  expect(report.versions?.entries[0]).toMatchObject({
    status: "observed",
    name: "printk",
    reason: null,
    crc_hex: "0000000012345678",
  });
  expect(report.versions?.entries[1]).toMatchObject({
    status: "malformed",
    name: null,
    reason: "version_name_unterminated",
    crc_hex: "0000000000000011",
  });
});

it("hashes the entire appended signature through bounded source reads", async () => {
  const pkcs7 = Buffer.alloc((2 << 20) + 17, 0x6a);
  pkcs7[0] = 0x31;
  pkcs7[pkcs7.length - 1] = 0x7f;
  const trailer = moduleSignatureTrailer(pkcs7);
  const bytes = kernelModuleFixture({ signature: trailer });
  const signatureOffset = bytes.length - trailer.length;
  const end = signatureOffset + pkcs7.length;
  const reads: Array<{ offset: number; length: number }> = [];
  const source = {
    size: bytes.length,
    prefix: bytes.subarray(0, 4096),
    readRange: async (offset: number, length: number) => {
      if (offset < end && offset + length > signatureOffset)
        reads.push({ offset, length });
      return bytes.subarray(offset, offset + length);
    },
  };
  const artifact = {
    path: artifactPath,
    sha256: "ab".repeat(32),
    bytes: bytes.length,
  };
  const input = inspectKernelModuleInputSchema.parse({ path: artifactPath });
  const report = await parseKernelModuleFromHandle(source, artifact, input);
  expect(report.signature?.pkcs7).toEqual({
    location: { offset: signatureOffset, bytes: pkcs7.length },
    sha256: createHash("sha256").update(pkcs7).digest("hex"),
  });
  let nextOffset = signatureOffset;
  for (const { offset, length } of reads) {
    expect(offset).toBe(nextOffset);
    expect(length).toBeLessThanOrEqual(1 << 20);
    nextOffset += length;
  }
  expect(nextOffset).toBe(end);
  await expect(
    parseKernelModuleFromHandle(
      {
        ...source,
        readRange: async (offset, length) =>
          offset + length === end
            ? bytes.subarray(offset, end - 1)
            : source.readRange(offset, length),
      },
      artifact,
      input,
    ),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});

it("reports an inconsistent signature length without a PKCS#7 range", async () => {
  const report = await parse(
    kernelModuleFixture({
      signature: moduleSignatureTrailer(Buffer.from("abcd"), 50_000),
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.signature).toMatchObject({
    status: "malformed",
    reason: "signature_length_inconsistent",
    pkcs7: null,
    info: { sig_len: 50_000, id_type: 2 },
  });
  expect(report.modinfo?.entries[0]?.key).toBe("license");
});

it("withholds PKCS#7 bytes for nonzero signature parameters and a non-PKCS7 id", async () => {
  const nonzero = Buffer.alloc(12);
  nonzero[0] = 1;
  nonzero[2] = 2;
  nonzero.writeUInt32BE(4, 8);
  const otherId = Buffer.alloc(12);
  otherId[0] = 1;
  otherId[3] = 2;
  otherId[2] = 1;
  otherId.writeUInt32BE(4, 8);
  const magic = Buffer.from(MODULE_SIGNATURE_MAGIC, "latin1");
  const payload = Buffer.from("abcd");
  expect(
    (
      await parse(
        kernelModuleFixture({
          signature: Buffer.concat([payload, nonzero, magic]),
        }),
      )
    ).signature,
  ).toMatchObject({
    status: "malformed",
    reason: "signature_parameters_nonzero",
    pkcs7: null,
  });
  expect(
    (
      await parse(
        kernelModuleFixture({
          signature: Buffer.concat([payload, otherId, magic]),
        }),
      )
    ).signature,
  ).toMatchObject({
    status: "unsupported",
    reason: "signature_id_type_not_pkcs7",
    pkcs7: null,
    info: { id_type: 1 },
  });
});

it("does not examine kernel metadata on a non-relocatable ELF", async () => {
  const report = await parse(kernelModuleFixture({ type: 2 }));
  expect(report).toMatchObject({
    applicability: "not_applicable",
    type: 2,
    type_name: "executable",
    modinfo: null,
    versions: null,
    signature: null,
    coverage: { status: "not_applicable", examined_entries: 0 },
  });
});

it.each(["gzip", "xz", "zstd"] as const)(
  "recommends external decompression for a %s container",
  async (codec) => {
    const report = await parse(compressedKernelModuleContainer(codec));
    expect(report).toMatchObject({
      applicability: "unsupported",
      format: null,
      compression: { codec, status: "unsupported" },
      next_probe: { operation: "external_decompression" },
      modinfo: null,
      coverage: { status: "unsupported", examined_entries: 0 },
    });
    expect(report.next_probe?.rationale).toContain(codec);
    expect(report.next_probe?.rationale).toContain("external");
    expect(report.next_probe?.rationale).toContain(
      "call inspect_kernel_module on the decompressed file",
    );
  },
);

it("fails closed when the combined entry budget is exhausted", async () => {
  let failure: unknown;
  try {
    await parse(kernelModuleFixture(), { max_entries: 7 });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  expect(failure).toMatchObject({ reason: "limit", boundary: "capacity" });
});

it("examines the first of two .modinfo sections and records the duplicate", async () => {
  const report = await parse(
    kernelModuleFixture({
      modinfo: Buffer.from("name=first\0"),
      sharedNameSections: {
        name: ".modinfo",
        count: 1,
        body: Buffer.from("name=second\0"),
      },
    }),
  );
  expect(report.modinfo?.entries.map(({ key, value }) => [key, value])).toEqual(
    [["name", "first"]],
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContainEqual(
    expect.stringMatching(/multiple.*\.modinfo.*first.*examined/iu),
  );
});

it.each([
  { index: 1, key: "modinfo" },
  { index: 2, key: "versions" },
] as const)(
  "keeps $key metadata unreadable when its storage is unavailable",
  async ({ index, key }) => {
    const header = 64 + index * 64;
    const compressed = kernelModuleFixture();
    compressed.writeBigUInt64LE(0x800n, header + 8);
    const packed = await parse(compressed);
    expect(packed.coverage.status).toBe("partial");
    expect(packed[key]).toMatchObject({
      status: "unsupported",
      entries: [],
      reason: `${key}_section_compressed`,
    });
    for (const nobits of [true, false]) {
      const bytes = kernelModuleFixture();
      if (nobits) bytes.writeUInt32LE(8, header + 4);
      else bytes.writeBigUInt64LE(1_000_000n, header + 24);
      expect((await parse(bytes))[key]).toMatchObject({
        status: "malformed",
        location: null,
        entries: [],
        reason: `${key}_section_not_file_backed`,
      });
    }
  },
);

it("keeps presence without a file range for a NOBITS module structure", async () => {
  const bytes = kernelModuleFixture();
  bytes.writeUInt32LE(8, 64 + 64 * 3 + 4);
  expect((await parse(bytes)).this_module).toMatchObject({
    status: "present",
    location: null,
    layout: "unknown",
  });
});

it("rejects ELF bytes preceding a bare signature magic as an inconsistent trailer", async () => {
  const report = await parse(
    kernelModuleFixture({
      signature: Buffer.from(MODULE_SIGNATURE_MAGIC, "latin1"),
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.signature).toMatchObject({
    status: "malformed",
    reason: "signature_length_inconsistent",
    pkcs7: null,
  });
  expect(report.modinfo?.entries[0]?.key).toBe("license");
});

it("records a missing trailer as observed absence", async () => {
  const report = await parse(kernelModuleFixture({ signature: null }));
  expect(report.signature).toMatchObject({
    status: "absent",
    magic: null,
    info: null,
    pkcs7: null,
    reason: null,
  });
  expect(report.limitations.join("\n")).toContain(
    "not proof the module is unsigned",
  );
});

it("reports unbacked __ksymtab ranges while keeping module metadata", async () => {
  const bytes = kernelModuleFixture();
  bytes.writeUInt32LE(8, 64 + 64 * 4 + 4);
  const report = await parse(bytes);
  expect(report.ksymtab?.sections).toEqual([]);
  expect(report.limitations).toContainEqual(
    expect.stringMatching(
      /1 __ksymtab\*.*not file-backed.*ranges are unknown/iu,
    ),
  );
  expect(report.modinfo?.entries[0]?.key).toBe("license");
});

it("charges many sections sharing one huge __ksymtab name to the entry budget", async () => {
  const name = `__ksymtab_${"x".repeat(65_490)}`;
  const bytes = kernelModuleFixture({
    sharedNameSections: { name, count: 8192 },
  });
  const refused = parse(bytes);
  await expect(refused).rejects.toBeInstanceOf(ArtifactReaderFailure);
  await expect(refused).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
  });
  const report = await parse(bytes, { max_entries: 65_536 });
  const huge = report.ksymtab?.sections.slice(1) ?? [];
  expect(huge).toHaveLength(8192);
  expect(
    huge.every(
      (section) =>
        section.name === null &&
        section.reason === "ksymtab_name_exceeds_limit",
    ),
  ).toBe(true);
  expect(report.ksymtab?.sections[0]).toMatchObject({
    name: "__ksymtab",
    reason: null,
  });
  expect(report.coverage).toEqual({
    status: "partial",
    examined_entries: 8201,
  });
  expect(JSON.stringify(report).length).toBeLessThan(2 * 1024 * 1024);
});

it.each([
  [64, true],
  [64, false],
  [32, true],
  [32, false],
] as const)(
  "decodes __ksymtab_strings and __kcrctab / __kcrctab_gpl on ELF%s little=%s",
  async (bits, little) => {
    const strings = Buffer.from(
      "\0exported_fn\0EXPORT_NS\0gpl_fn\0\0",
      "latin1",
    );
    const kcrctab = crc32Array([0x12345678], little);
    const kcrctabGpl = crc32Array([0xdeadbeef, 0x0000cafe], little);
    const bytes = kernelModuleFixture({
      bits,
      little,
      ksymtabStrings: strings,
      kcrctab,
      kcrctabGpl,
    });
    const report = await parse(bytes);
    expect(report.coverage).toEqual({
      status: "partial",
      examined_entries: 13,
    });
    expect(report.ksymtab?.sections.map((section) => section.name)).toEqual([
      "__ksymtab",
      "__ksymtab_strings",
    ]);
    expect(report.ksymtab?.strings).toMatchObject({
      status: "present",
      sha256: createHash("sha256").update(strings).digest("hex"),
      reason: null,
    });
    expect(
      report.ksymtab?.strings?.entries.map((entry) => [
        entry.value,
        entry.status,
        entry.omitted,
      ]),
    ).toEqual([
      ["exported_fn", "observed", false],
      ["EXPORT_NS", "observed", false],
      ["gpl_fn", "observed", false],
    ]);
    for (const [table, bytes] of [
      [report.ksymtab?.kcrctab, kcrctab],
      [report.ksymtab?.kcrctab_gpl, kcrctabGpl],
    ] as const) {
      expect(table).toMatchObject({
        status: "unsupported",
        entry_bytes: null,
        entries: [],
        reason: "kcrctab_layout_unsupported",
        location: { bytes: bytes.length },
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    expect(report.limitations.join("\n")).toContain("PREL32");
    expect(report.limitations.join("\n")).toContain("relocations");
  },
);

it.each([
  ["legacy unsigned-long", Buffer.from("7856341200000000", "hex")],
  ["relative reference", Buffer.from("fcffffff", "hex")],
  ["unrelocated placeholder", Buffer.alloc(4)],
])(
  "retains an unproven %s export CRC layout without decoding it",
  async (_name, bytes) => {
    const report = await parse(kernelModuleFixture({ kcrctab: bytes }));
    expect(report.ksymtab?.kcrctab).toMatchObject({
      status: "unsupported",
      entry_bytes: null,
      entries: [],
      reason: "kcrctab_layout_unsupported",
      location: { bytes: bytes.length },
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(report.modinfo?.status).toBe("present");
    expect(report.coverage.status).toBe("partial");
  },
);

it("handles malformed, oversized, compressed, unbacked, and over-budget __ksymtab_strings and __kcrctab*", async () => {
  const longSym = "s".repeat(4097);
  const strings = Buffer.from(`ok_sym\0${longSym}\0unterm`, "latin1");
  const report = await parse(
    kernelModuleFixture({
      ksymtabStrings: strings,
      kcrctab: Buffer.from([1, 2, 3]),
      extraSections: [{ name: "__kcrctab_unused", body: Buffer.alloc(4) }],
    }),
  );
  expect(report.coverage.status).toBe("partial");
  expect(report.ksymtab?.strings?.entries).toMatchObject([
    {
      index: 0,
      value: "ok_sym",
      status: "observed",
      reason: null,
      omitted: false,
    },
    {
      index: 1,
      value: null,
      raw_hex: null,
      raw_sha256: createHash("sha256")
        .update(Buffer.from(`${longSym}\0`, "latin1"))
        .digest("hex"),
      status: "observed",
      reason: null,
      omitted: true,
    },
    {
      index: 2,
      value: null,
      status: "malformed",
      reason: "ksymtab_string_unterminated",
      omitted: false,
    },
  ]);
  expect(report.ksymtab?.kcrctab).toMatchObject({
    status: "unsupported",
    entry_bytes: null,
    reason: "kcrctab_layout_unsupported",
    entries: [],
  });
  expect(report.limitations.join("\n")).toContain(
    "Additional __kcrctab* sections",
  );

  const compressed = await parse(
    kernelModuleFixture({
      extraSections: [
        { name: "__ksymtab_strings", flags: 0x800n, body: Buffer.from("a\0") },
        { name: "__kcrctab_gpl", flags: 0x800n, body: Buffer.alloc(4) },
      ],
    }),
  );
  expect(compressed.coverage.status).toBe("partial");
  expect(compressed.ksymtab?.strings).toMatchObject({
    status: "unsupported",
    reason: "ksymtab_strings_section_compressed",
    entries: [],
  });
  expect(compressed.ksymtab?.kcrctab_gpl).toMatchObject({
    status: "unsupported",
    reason: "kcrctab_section_compressed",
    entries: [],
  });

  const nobits = await parse(
    kernelModuleFixture({
      extraSections: [
        { name: "__ksymtab_strings", type: 8, body: Buffer.alloc(0) },
        { name: "__kcrctab", type: 8, body: Buffer.alloc(0) },
      ],
    }),
  );
  expect(nobits.coverage.status).toBe("partial");
  expect(nobits.ksymtab?.strings).toMatchObject({
    status: "malformed",
    reason: "ksymtab_strings_section_not_file_backed",
    location: null,
  });
  expect(nobits.ksymtab?.kcrctab).toMatchObject({
    status: "malformed",
    reason: "kcrctab_section_not_file_backed",
    location: null,
  });

  await expect(
    parse(
      kernelModuleFixture({
        ksymtabStrings: Buffer.from("a\0b\0c\0", "latin1"),
      }),
      { max_entries: 11 },
    ),
  ).rejects.toMatchObject({ reason: "limit", boundary: "capacity" });

  await expect(
    parse(
      kernelModuleFixture({
        versionExtNames: Buffer.from("a\0b\0c\0d\0", "latin1"),
        versionExtCrcs: crc32Array([1, 2, 3, 4], true),
      }),
      { max_entries: 11 },
    ),
  ).rejects.toMatchObject({ reason: "limit", boundary: "capacity" });
});

it.each([
  [64, true],
  [64, false],
  [32, true],
  [32, false],
] as const)(
  "decodes CONFIG_EXTENDED_MODVERSIONS with long symbol names on ELF%s little=%s",
  async (bits, little) => {
    const longRustName = `_RNvNtCs1234_${"long_module_segment_".repeat(6)}func`;
    expect(longRustName.length).toBeGreaterThan(64);
    const ext = extendedVersionSections(
      [
        { crc: 0x01020304, name: "printk" },
        { crc: 0xdeadbeef, name: longRustName },
      ],
      little,
    );
    const bytes = kernelModuleFixture({
      bits,
      little,
      versions: null,
      versionExtNames: Buffer.concat([ext.names, Buffer.alloc(3)]),
      versionExtCrcs: ext.crcs,
    });
    const report = await parse(bytes);
    expect(report.coverage).toEqual({
      status: "complete",
      examined_entries: 9,
    });
    expect(report.versions?.status).toBe("absent");
    expect(report.extended_versions).toMatchObject({
      status: "present",
      entry_crc_bytes: 4,
      names_section: { status: "present", count: 2, reason: null },
      crcs_section: { status: "present", count: 2, reason: null },
      reason: null,
    });
    expect(
      report.extended_versions?.entries.map((entry) => [
        entry.crc_hex,
        entry.name,
        entry.status,
      ]),
    ).toEqual([
      ["01020304", "printk", "observed"],
      ["deadbeef", longRustName, "observed"],
    ]);
    expect(report.limitations.join("\n")).toContain(
      "CONFIG_EXTENDED_MODVERSIONS",
    );
  },
);

const versionNames = (names: string) => Buffer.from(names, "latin1");

it.each([
  {
    name: "missing CRCs",
    sections: { versionExtNames: versionNames("printk\0") },
    expected: {
      reason: "version_ext_crcs_missing",
      names_section: { status: "present" },
      crcs_section: { status: "absent" },
    },
  },
  {
    name: "missing names",
    sections: { versionExtCrcs: crc32Array([1], true) },
    expected: {
      reason: "version_ext_names_missing",
      names_section: { status: "absent" },
      crcs_section: { status: "present", count: 1 },
    },
  },
  {
    name: "a partial CRC",
    sections: {
      versionExtNames: versionNames("printk\0"),
      versionExtCrcs: Buffer.from([1, 2, 3]),
    },
    expected: { reason: "version_ext_crcs_size_not_multiple" },
  },
  {
    name: "fewer names than CRCs",
    sections: {
      versionExtNames: versionNames("printk\0"),
      versionExtCrcs: crc32Array([1, 2], true),
    },
    expected: {
      reason: "version_ext_count_mismatch",
      names_section: { status: "present", count: 1 },
      crcs_section: { status: "present", count: 2 },
    },
  },
  {
    name: "more names than CRCs",
    sections: {
      versionExtNames: versionNames("printk\0extra_sym\0"),
      versionExtCrcs: crc32Array([1], true),
    },
    expected: {
      reason: "version_ext_count_mismatch",
      names_section: { status: "present", count: 2 },
      crcs_section: { status: "present", count: 1 },
    },
  },
])(
  "reports extended versions with $name as malformed",
  async ({ sections, expected }) => {
    const report = await parse(
      kernelModuleFixture({ versions: null, ...sections }),
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.extended_versions).toMatchObject({
      status: "malformed",
      entries: [],
      ...expected,
    });
  },
);

it("keeps extended versions unknown when section names are unavailable", async () => {
  const bytes = kernelModuleFixture({
    versions: null,
    versionExtCrcs: crc32Array([1], true),
  });
  bytes.writeUInt16LE(0, 62);
  const { extended_versions } = await parse(bytes);
  expect(extended_versions).toMatchObject({
    status: "unknown",
    names_section: { status: "unknown" },
  });
});

const malformedName = (reason: string) => ({
  name: null,
  status: "malformed",
  reason,
  omitted: false,
});

it.each([
  {
    names: "printk\0module_layout",
    entries: [
      { name: "printk", status: "observed", reason: null },
      malformedName("version_ext_name_unterminated"),
    ],
  },
  {
    names: `\0${"r".repeat(4097)}\0`,
    entries: [
      malformedName("version_ext_empty_name"),
      {
        name: null,
        name_raw_hex: null,
        status: "observed",
        reason: null,
        omitted: true,
      },
    ],
  },
])(
  "keeps each unusable extended version name on its own entry %#",
  async ({ names, entries }) => {
    const report = await parse(
      kernelModuleFixture({
        versions: null,
        versionExtNames: versionNames(names),
        versionExtCrcs: crc32Array([1, 2], true),
      }),
    );
    expect(report.coverage.status).toBe("partial");
    expect(report.extended_versions?.entries).toMatchObject(
      entries.map((entry, index) => ({ index, ...entry })),
    );
  },
);

it.each([
  ["a\0b\0c\0", [1, 2, 3]],
  ["a\0b\0c\0d\0", [1]],
])(
  "counts extended versions %j against the entry budget",
  async (names, crcs) => {
    await expect(
      parse(
        kernelModuleFixture({
          versions: null,
          versionExtNames: versionNames(names),
          versionExtCrcs: crc32Array(crcs, true),
        }),
        { max_entries: 9 },
      ),
    ).rejects.toMatchObject({ reason: "limit", boundary: "capacity" });
  },
);

it("charges mismatched CONFIG_EXTENDED_MODVERSIONS work against max_entries before later sections", async () => {
  const moreNamesBytes = kernelModuleFixture({
    modinfo: null,
    versions: null,
    ksymtab: null,
    versionExtNames: Buffer.from("a\0b\0c\0d\0", "latin1"),
    versionExtCrcs: crc32Array([1, 2, 3], true),
    ksymtabStrings: Buffer.from("a\0b\0c\0d\0", "latin1"),
  });
  for (const max_entries of [4, 8]) {
    await expect(parse(moreNamesBytes, { max_entries })).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
    });
  }
  const withinBudget = await parse(moreNamesBytes, { max_entries: 9 });
  expect(withinBudget.extended_versions).toMatchObject({
    status: "malformed",
    reason: "version_ext_count_mismatch",
    names_section: { count: 4 },
    crcs_section: { count: 3 },
    entries: [],
  });
  expect(withinBudget.ksymtab?.strings?.entries).toHaveLength(4);
  expect(withinBudget.coverage).toEqual({
    status: "partial",
    examined_entries: 5,
  });

  const fewerNamesBytes = kernelModuleFixture({
    modinfo: null,
    versions: null,
    ksymtab: null,
    versionExtNames: Buffer.from("a\0b\0c\0", "latin1"),
    versionExtCrcs: crc32Array([1, 2, 3, 4], true),
    ksymtabStrings: Buffer.from("a\0b\0c\0d\0", "latin1"),
  });
  await expect(
    parse(fewerNamesBytes, { max_entries: 8 }),
  ).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
  });
  const fewerWithinBudget = await parse(fewerNamesBytes, { max_entries: 9 });
  expect(fewerWithinBudget.ksymtab?.strings?.entries).toHaveLength(4);
  expect(fewerWithinBudget.coverage).toEqual({
    status: "partial",
    examined_entries: 5,
  });
});

it.each(
  (["__ksymtab_strings", "__version_ext_names"] as const).flatMap(
    (sectionName) =>
      (["padding", "terminated", "unterminated", "excess"] as const)
        .filter(
          (kind) => kind !== "excess" || sectionName === "__version_ext_names",
        )
        .map((kind) => ({ sectionName, kind })),
  ),
)(
  "checkpoints and honors abort signals during $kind scans in $sectionName",
  async ({ sectionName, kind }) => {
    const padding = Buffer.alloc(131_072);
    const longName = Buffer.alloc(131_072, 97);
    const longRecord =
      kind === "unterminated"
        ? longName
        : Buffer.concat([longName, Buffer.from([0])]);
    const fixtureInput = {
      modinfo: null,
      versions: null,
      ksymtab: null,
      ...(sectionName === "__ksymtab_strings"
        ? {
            ksymtabStrings:
              kind === "padding"
                ? Buffer.concat([padding, Buffer.from("exported\0", "latin1")])
                : longRecord,
          }
        : {
            versionExtNames:
              kind === "padding"
                ? Buffer.concat([Buffer.from("printk\0", "latin1"), padding])
                : kind === "excess"
                  ? Buffer.concat([Buffer.from("printk\0"), longRecord])
                  : longRecord,
            versionExtCrcs: crc32Array([0xdeadbeef], true),
          }),
      kcrctab: crc32Array([0x12345678], true),
    };
    const bytes = kernelModuleFixture(fixtureInput);
    const scanBytes =
      sectionName === "__version_ext_names"
        ? kernelModuleFixture({
            ...fixtureInput,
            versionExtCrcs: Buffer.alloc(0),
          })
        : bytes;
    const expectedDigest = createHash("sha256")
      .update(
        "ksymtabStrings" in fixtureInput
          ? fixtureInput.ksymtabStrings
          : fixtureInput.versionExtNames,
      )
      .digest("hex");

    const runWithPause = async (abortAtCheckpoint: boolean) => {
      const controller = new AbortController();
      const abortReason = new Error(`cancelled in ${sectionName} padding`);
      const gate = phaseGate();
      let reads = 0;
      let checkpoints = 0;
      let sectionHashed = false;
      const hashing = new Set<Hash>();
      const prototype = Object.getPrototypeOf(createHash("sha256")) as Hash;
      const update = prototype.update;
      const digest = prototype.digest;
      const updateSpy = vi
        .spyOn(prototype, "update")
        .mockImplementation(function (this: Hash, data, encoding) {
          hashing.add(this);
          return update.call(this, data, encoding);
        });
      const digestSpy = vi
        .spyOn(prototype, "digest")
        .mockImplementation(function (this: Hash, encoding) {
          const value = digest.call(this, encoding);
          hashing.delete(this);
          if (value === expectedDigest) sectionHashed = true;
          return value;
        });
      const pending = parseKernelModuleFromHandle(
        {
          size: scanBytes.length,
          prefix: scanBytes.subarray(0, 4096),
          readRange: async (offset, length) => {
            reads += 1;
            return scanBytes.subarray(offset, offset + length);
          },
        },
        {
          path: artifactPath,
          sha256: "ab".repeat(32),
          bytes: scanBytes.length,
        },
        inspectKernelModuleInputSchema.parse({ path: artifactPath }),
        controller.signal,
        async () => {
          if (sectionHashed && hashing.size === 0) {
            checkpoints += 1;
            if (checkpoints === 1) await gate.hold();
          }
          await yieldArtifactRead(controller.signal);
        },
      );
      try {
        await gate.reached(pending, `${sectionName} scan checkpoint`);
        const pausedReads = reads;
        await expect(
          Promise.race([pending, setImmediate("waiting")]),
        ).resolves.toBe("waiting");
        expect(reads).toBe(pausedReads);
        expect(checkpoints).toBe(1);
        if (abortAtCheckpoint) {
          controller.abort(abortReason);
          gate.release();
          await expect(pending).rejects.toMatchObject({
            reason: "cancelled",
            cancellation: { reason: abortReason },
          });
          expect(reads).toBe(pausedReads);
          return null;
        }
        gate.release();
        const report = kernelModuleSchema.parse(await pending);
        expect(checkpoints).toBe(kind === "unterminated" ? 1 : 2);
        return report;
      } finally {
        gate.release();
        await pending.catch(() => undefined);
        digestSpy.mockRestore();
        updateSpy.mockRestore();
      }
    };

    await runWithPause(true);
    const scanned = await runWithPause(false);
    const completed =
      sectionName === "__version_ext_names" ? await parse(bytes) : scanned;
    expect(completed?.ksymtab?.kcrctab).toMatchObject({
      status: "unsupported",
      entry_bytes: null,
      entries: [],
      reason: "kcrctab_layout_unsupported",
      sha256: createHash("sha256")
        .update(crc32Array([0x12345678], true))
        .digest("hex"),
    });
    if (kind === "padding") {
      if (sectionName === "__ksymtab_strings")
        expect(
          completed?.ksymtab?.strings?.entries.map((entry) => entry.value),
        ).toEqual(["exported"]);
      else
        expect(
          completed?.extended_versions?.entries.map((entry) => entry.name),
        ).toEqual(["printk"]);
    } else if (sectionName === "__ksymtab_strings") {
      expect(completed?.ksymtab?.strings?.entries[0]).toMatchObject({
        value: null,
        status: kind === "unterminated" ? "malformed" : "observed",
        omitted: kind !== "unterminated",
      });
    } else {
      expect(completed?.extended_versions).toMatchObject({
        status: kind === "excess" ? "malformed" : "present",
        reason: kind === "excess" ? "version_ext_count_mismatch" : null,
      });
      if (kind === "unterminated") {
        expect(completed?.extended_versions?.entries[0]).toMatchObject({
          status: "malformed",
          reason: "version_ext_name_unterminated",
        });
        expect(completed?.coverage.status).toBe("partial");
      }
    }
  },
);

it.each([
  "modinfo",
  "versions",
  "ksymtabStrings",
  "kcrctab",
  "versionExtNames",
  "versionExtCrcs",
] as const)(
  "bounds digest work and honors cancellation inside a large %s section",
  async (section) => {
    const content = Buffer.alloc(131_072, 113);
    const payload =
      section === "modinfo"
        ? Buffer.concat([
            Buffer.from("description="),
            content,
            Buffer.from([0]),
          ])
        : section === "versions" ||
            section === "kcrctab" ||
            section === "versionExtCrcs"
          ? content
          : Buffer.concat([content, Buffer.from([0])]);
    const bytes = kernelModuleFixture({
      modinfo: null,
      versions: null,
      ksymtab: null,
      signature: null,
      ...(section === "versionExtNames"
        ? { versionExtNames: payload, versionExtCrcs: crc32Array([1], true) }
        : section === "versionExtCrcs"
          ? {
              versionExtNames: Buffer.from("symbol\0"),
              versionExtCrcs: payload,
            }
          : { [section]: payload }),
    });
    const input = inspectKernelModuleInputSchema.parse({
      path: artifactPath,
      max_entries: 65_536,
    });
    const expectedDigest = createHash("sha256").update(payload).digest("hex");
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const reason = new Error("cancel during section digest");
      const prototype = Object.getPrototypeOf(createHash("sha256")) as Hash;
      const update = prototype.update;
      let active: Hash | undefined;
      let hashed = 0;
      let largestChunk = 0;
      const spy = vi.spyOn(prototype, "update").mockImplementation(function (
        this: Hash,
        data,
        encoding,
      ) {
        if (
          ArrayBuffer.isView(data) &&
          data.byteLength >= 65_536 &&
          active === undefined
        )
          active = this;
        if (this === active && ArrayBuffer.isView(data)) {
          hashed += data.byteLength;
          largestChunk = Math.max(largestChunk, data.byteLength);
        }
        return update.call(this, data, encoding);
      });
      try {
        const pending = parseKernelModuleFromHandle(
          {
            size: bytes.length,
            prefix: bytes.subarray(0, 4096),
            readRange: async (offset, length) =>
              bytes.subarray(offset, offset + length),
          },
          { path: artifactPath, sha256: "ab".repeat(32), bytes: bytes.length },
          input,
          controller.signal,
          async () => {
            if (cancel && active !== undefined) controller.abort(reason);
            await yieldArtifactRead(controller.signal);
          },
        );
        if (cancel) {
          await expect(pending).rejects.toMatchObject({
            reason: "cancelled",
            cancellation: { reason },
          });
          expect(hashed).toBeLessThan(payload.length);
        } else {
          const report = kernelModuleSchema.parse(await pending);
          const digest =
            section === "modinfo"
              ? report.modinfo?.sha256
              : section === "versions"
                ? report.versions?.sha256
                : section === "ksymtabStrings"
                  ? report.ksymtab?.strings?.sha256
                  : section === "kcrctab"
                    ? report.ksymtab?.kcrctab?.sha256
                    : section === "versionExtNames"
                      ? report.extended_versions?.names_section.sha256
                      : report.extended_versions?.crcs_section.sha256;
          expect(digest).toBe(expectedDigest);
          expect(hashed).toBe(payload.length);
        }
        expect(largestChunk).toBe(65_536);
      } finally {
        spy.mockRestore();
      }
    }
  },
);
