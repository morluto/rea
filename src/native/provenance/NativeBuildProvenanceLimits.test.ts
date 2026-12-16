import { describe, expect, it, vi } from "vitest";
import { isNativeStructureFailure } from "../../domain/binaryContainer.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  NATIVE_BUILD_PROVENANCE_FINDINGS,
  nativeBuildProvenanceSchema,
  type NativeBuildProvenance,
} from "../../domain/native/nativeBuildProvenance.js";
import {
  armAttributesSection,
  elfProvenanceFixture,
  machoCommandsFixture,
  peProvenanceFixture,
} from "./NativeBuildProvenance.fixture.js";
import { readNativeBuildProvenance } from "./NativeBuildProvenanceReaders.js";

const artifact = (bytes: Buffer) => ({
  path: "/artifacts/image",
  sha256: "0".repeat(64),
  bytes: bytes.length,
});

const read = (bytes: Buffer): NativeBuildProvenance =>
  nativeBuildProvenanceSchema.parse(
    readNativeBuildProvenance(bytes, artifact(bytes)),
  );

const source = (report: NativeBuildProvenance, name: string) =>
  report.sources.find((entry) => entry.source === name);

const strings = (values: readonly string[]): Buffer =>
  Buffer.from(`\0${values.join("\0")}\0`, "latin1");

const SHF_COMPRESSED = 0x800;
const SHT_ARM_ATTRIBUTES = 0x70000003;

/** Point section `index` (1-based, in fixture order) past the end of the file. */
const moveSectionPastEnd = (bytes: Buffer, index: number): Buffer => {
  const copy = Buffer.from(bytes);
  const header = copy.readUInt32LE(32) + index * 40;
  copy.writeUInt32LE(copy.length + 0x1000, header + 16);
  return copy;
};

describe("build provenance finding budget", () => {
  it("counts repeats of one .comment string on a single row", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".comment",
          type: 1,
          data: strings(Array.from({ length: 20_000 }, () => "a")),
        },
      ]),
    );
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.occurrences).toBe(20_000);
    expect(report.omitted_findings).toBe(0);
  });

  it("counts findings past the collection bound, repeats included", () => {
    const distinct = Array.from(
      { length: NATIVE_BUILD_PROVENANCE_FINDINGS.default_value + 3 },
      (_, index) => `ident ${String(index)}`,
    );
    const late = distinct.at(-1) ?? "";
    const report = read(
      elfProvenanceFixture([
        { name: ".comment", type: 1, data: strings([...distinct, late]) },
      ]),
    );
    expect(report.coverage).toMatchObject({
      status: "partial",
      total_findings: NATIVE_BUILD_PROVENANCE_FINDINGS.default_value,
    });
    expect(report.omitted_findings).toBe(4);
  });

  it("keeps long values apart when only their clipped text is equal", () => {
    const prefix = "x".repeat(300);
    const report = read(
      elfProvenanceFixture([
        {
          name: ".comment",
          type: 1,
          data: strings([`${prefix}-one`, `${prefix}-two`, `${prefix}-one`]),
        },
      ]),
    );
    expect(report.findings.map((row) => row.occurrences)).toEqual([2, 1]);
    expect(report.findings[0]?.value).toHaveLength(256);
    expect(report.findings[0]?.value.endsWith("…")).toBe(true);
  });
});

describe("build provenance source status", () => {
  it("marks compressed sections not examined instead of absent", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".comment",
          type: 1,
          flags: SHF_COMPRESSED,
          data: Buffer.alloc(24),
        },
        {
          name: ".ARM.attributes",
          type: SHT_ARM_ATTRIBUTES,
          flags: SHF_COMPRESSED,
          data: Buffer.alloc(24),
        },
      ]),
    );
    expect(source(report, "elf_comment")?.status).toBe("not_examined");
    expect(source(report, "arm_attributes")?.status).toBe("not_examined");
  });

  it("marks sections whose bytes lie outside the file malformed", () => {
    const bytes = moveSectionPastEnd(
      moveSectionPastEnd(
        elfProvenanceFixture([
          { name: ".comment", type: 1, data: strings(["GCC: (GNU) 12.2.0"]) },
          {
            name: ".ARM.attributes",
            type: SHT_ARM_ATTRIBUTES,
            data: armAttributesSection([{ tag: 5, text: "Cortex-A7" }]),
          },
        ]),
        1,
      ),
      2,
    );
    const report = read(bytes);
    expect(source(report, "elf_comment")?.status).toBe("malformed");
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
  });

  it("decodes Arm attribute values wider than 32 bits instead of truncating them", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".ARM.attributes",
          type: SHT_ARM_ATTRIBUTES,
          data: armAttributesSection([
            { tag: 28, raw: [0x81, 0x80, 0x80, 0x80, 0x80, 0x01] },
          ]),
        },
      ]),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        name: "Tag_ABI_VFP_args",
        value: "34359738369",
        meaning: null,
      }),
    );
  });

  it("refuses an Arm attribute value above the exact-integer range", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".ARM.attributes",
          type: SHT_ARM_ATTRIBUTES,
          data: armAttributesSection([
            { tag: 28, raw: [...Array<number>(8).fill(0xff), 0x7f] },
          ]),
        },
      ]),
    );
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
    expect(report.findings).toEqual([]);
  });
});

describe("Mach-O build version command sizes", () => {
  it("marks a short LC_BUILD_VERSION malformed instead of skipping it", () => {
    const report = read(
      machoCommandsFixture([
        { command: LC.BUILD_VERSION, body: Buffer.alloc(8) },
      ]),
    );
    expect(source(report, "macho_build_version")?.status).toBe("malformed");
  });

  it("requires version-min commands to be exactly 16 bytes", () => {
    for (const body of [Buffer.alloc(16), Buffer.alloc(0)]) {
      const report = read(
        machoCommandsFixture([{ command: LC.VERSION_MIN_MACOSX, body }]),
      );
      expect(source(report, "macho_build_version")?.status).toBe("malformed");
    }
    const exact = read(
      machoCommandsFixture([
        { command: LC.VERSION_MIN_MACOSX, body: Buffer.alloc(8) },
      ]),
    );
    expect(source(exact, "macho_build_version")?.status).toBe("read");
    expect(exact.findings[0]?.name).toBe("macOS minimum version");
  });
});

it("applies max_structure_bytes to the container directory", () => {
  const bytes = elfProvenanceFixture([
    { name: ".comment", type: 1, data: strings(["GCC: (GNU) 12.2.0"]) },
  ]);
  let failure: unknown;
  try {
    readNativeBuildProvenance(bytes, artifact(bytes), { structureBytes: 64 });
  } catch (cause) {
    failure = cause;
  }
  expect(isNativeStructureFailure(failure)).toBe(true);
  expect(
    readNativeBuildProvenance(bytes, artifact(bytes), { structureBytes: 4096 })
      .findings,
  ).toHaveLength(1);
});

describe("build provenance paging", () => {
  it("keeps findings past the first page retrievable", () => {
    const comments = Array.from(
      { length: 600 },
      (_, index) => `ident ${String(index)}`,
    );
    const bytes = elfProvenanceFixture([
      {
        name: ".comment",
        type: 1,
        data: strings(comments),
      },
      {
        name: ".ARM.attributes",
        type: SHT_ARM_ATTRIBUTES,
        data: armAttributesSection([{ tag: 5, text: "Cortex-A9" }]),
      },
    ]);
    const first = read(bytes);
    expect(first.coverage).toEqual({
      status: "complete",
      total_findings: 601,
      returned_findings: 512,
      offset: 0,
      limit: 512,
    });
    const rest = nativeBuildProvenanceSchema.parse(
      readNativeBuildProvenance(bytes, artifact(bytes), {
        offset: 512,
        limit: 512,
      }),
    );
    expect(rest.coverage.returned_findings).toBe(89);
    expect(rest.findings.at(-1)).toMatchObject({
      name: "Tag_CPU_name",
      value: "Cortex-A9",
    });
  });
});

it("skips Rich text in the DOS stub and reads the real Rich header", () => {
  const bytes = peProvenanceFixture({
    rich: [{ product: 0x0104, build: 33145, count: 3 }],
  });
  bytes.write("Rich", 0x48, "latin1");
  const report = read(bytes);
  expect(source(report, "pe_rich_header")?.status).toBe("read");
  expect(
    report.findings
      .filter((row) => row.kind === "toolchain_record")
      .map((row) => row.value),
  ).toEqual(["product_id=0x0104 build=33145 count=3"]);
});

describe("build provenance hostile and unreadable inputs", () => {
  it("reads the Rich header after a DOS stub filled with Rich words in linear time", () => {
    const stub = Buffer.alloc(1024 * 1024);
    for (let at = 0; at + 4 <= stub.length; at += 4)
      stub.write("Rich", at, "latin1");
    const report = read(
      peProvenanceFixture({
        stub,
        rich: [{ product: 0x0104, build: 33145, count: 3 }],
      }),
    );
    expect(source(report, "pe_rich_header")?.status).toBe("read");
    expect(
      report.findings
        .filter((row) => row.kind === "toolchain_record")
        .map((row) => row.value),
    ).toEqual(["product_id=0x0104 build=33145 count=3"]);
  });

  it("marks sections not examined when section names are unavailable", () => {
    const bytes = elfProvenanceFixture([
      { name: ".comment", type: 1, data: strings(["GCC: (GNU) 12.2.0"]) },
      {
        name: ".ARM.attributes",
        type: SHT_ARM_ATTRIBUTES,
        data: armAttributesSection([{ tag: 5, text: "Cortex-A7" }]),
      },
    ]);
    bytes.writeUInt16LE(0, 50); // e_shstrndx = SHN_UNDEF
    const report = read(bytes);
    expect(source(report, "elf_comment")?.status).toBe("not_examined");
    expect(source(report, "arm_attributes")?.status).toBe("not_examined");
  });

  it("marks trailing bytes after the last attribute subsection malformed", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".ARM.attributes",
          type: SHT_ARM_ATTRIBUTES,
          data: Buffer.concat([
            armAttributesSection([{ tag: 5, text: "Cortex-A7" }]),
            Buffer.from([0x10, 0x00]),
          ]),
        },
      ]),
    );
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
    expect(report.findings.map((row) => row.value)).toContain("Cortex-A7");
  });

  it("names the simulator platform of an x86_64 image with a version-min command", () => {
    const report = read(
      machoCommandsFixture(
        [{ command: LC.VERSION_MIN_IPHONEOS, body: Buffer.alloc(8) }],
        0x01000007, // CPU_TYPE_X86_64
      ),
    );
    expect(report.findings[0]?.name).toBe("iOS Simulator minimum version");
  });
});

it("reads the S CPU profile as Application or Real-time", () => {
  const report = read(
    elfProvenanceFixture([
      {
        name: ".ARM.attributes",
        type: SHT_ARM_ATTRIBUTES,
        data: armAttributesSection([{ tag: 7, number: 0x53 }]),
      },
    ]),
  );
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      name: "Tag_CPU_arch_profile",
      value: "83",
      meaning: "Application or Real-time (classic programmer's model)",
    }),
  );
});

it.each([1, 2])(
  "marks compressed section %i malformed when its range is outside the file",
  (index) => {
    const bytes = moveSectionPastEnd(
      elfProvenanceFixture([
        {
          name: ".comment",
          type: 1,
          flags: SHF_COMPRESSED,
          data: Buffer.alloc(24),
        },
        {
          name: ".ARM.attributes",
          type: SHT_ARM_ATTRIBUTES,
          flags: SHF_COMPRESSED,
          data: Buffer.alloc(24),
        },
      ]),
      index,
    );
    const report = read(bytes);
    expect(
      source(report, index === 1 ? "elf_comment" : "arm_attributes")?.status,
    ).toBe("malformed");
    expect(report.coverage.status).toBe("partial");
  },
);

it("retains sibling findings while malformed attributes make coverage partial", () => {
  const report = read(
    elfProvenanceFixture([
      { name: ".comment", type: 1, data: strings(["GCC: (GNU) 12.2.0"]) },
      {
        name: ".ARM.attributes",
        type: SHT_ARM_ATTRIBUTES,
        data: Buffer.from([0]),
      },
    ]),
  );
  expect(report.findings.some((row) => row.name === "GCC")).toBe(true);
  expect(report.coverage.status).toBe("partial");
});

it.each([4, 8, 12])(
  "rejects a Rich header with invalid padding at byte %i",
  (offset) => {
    const bytes = peProvenanceFixture({
      rich: [{ product: 0x0104, build: 33145, count: 3 }],
    });
    bytes.writeUInt32LE(0, 0x80 + offset);
    const report = read(bytes);
    expect(source(report, "pe_rich_header")?.status).toBe("malformed");
    expect(
      report.findings.filter((row) => row.kind === "toolchain_record"),
    ).toEqual([]);
    expect(report.coverage.status).toBe("partial");
  },
);

it.each([
  { offset: 0xd0, key: 0x11223344 },
  { offset: 0xac, key: 0x5a5a1234 },
])(
  "keeps the valid Rich header before an invalid later marker at $offset",
  ({ offset, key }) => {
    const bytes = peProvenanceFixture({
      rich: [{ product: 0x0104, build: 33145, count: 3 }],
    });
    bytes.write("Rich", offset, "latin1");
    bytes.writeUInt32LE(key, offset + 4);
    const report = read(bytes);
    expect(source(report, "pe_rich_header")?.status).toBe("read");
    expect(
      report.findings
        .filter((row) => row.kind === "toolchain_record")
        .map((row) => row.value),
    ).toEqual(["product_id=0x0104 build=33145 count=3"]);
  },
);

it("selects the last valid Rich header and allows an empty one", () => {
  const bytes = peProvenanceFixture({
    rich: [{ product: 0x0104, build: 33145, count: 3 }],
  });
  bytes.copy(bytes, 0xb0, 0x80, 0xa0);
  bytes.writeUInt32LE((7 ^ 0x5a5a1234) >>> 0, 0xc4);
  expect(
    read(bytes)
      .findings.filter((row) => row.kind === "toolchain_record")
      .map((row) => row.value),
  ).toEqual(["product_id=0x0104 build=33145 count=7"]);
  expect(
    source(read(peProvenanceFixture({ rich: [] })), "pe_rich_header")?.status,
  ).toBe("read");
});

it.each([
  { type: 1, data: Buffer.alloc(0) },
  { type: 8, data: Buffer.alloc(24) },
])("keeps an empty or NOBITS compressed section absent", ({ type, data }) => {
  const report = read(
    elfProvenanceFixture([
      { name: ".comment", type, flags: SHF_COMPRESSED, data },
    ]),
  );
  expect(source(report, "elf_comment")?.status).toBe("absent");
  expect(report.coverage.status).toBe("complete");
});

it("recovers distinct findings by raising the collection allowance before paging", () => {
  const bytes = elfProvenanceFixture([
    {
      name: ".comment",
      type: 1,
      data: strings(["first", "second", "third", "first"]),
    },
  ]);
  const limited = readNativeBuildProvenance(bytes, artifact(bytes), {
    maxFindings: 2,
  });
  expect(limited.coverage).toMatchObject({
    status: "partial",
    total_findings: 2,
    omission_limits: [
      {
        control_kind: "parameter",
        parameter: "max_findings",
        effective_value: 2,
      },
    ],
  });
  expect(limited.findings[0]?.occurrences).toBe(2);
  expect(limited.omitted_findings).toBe(1);
  const recovered = readNativeBuildProvenance(bytes, artifact(bytes), {
    maxFindings: 3,
    offset: 2,
  });
  expect(recovered.coverage.status).toBe("complete");
  expect(recovered.coverage.omission_limits).toBeUndefined();
  expect(recovered.findings.map((row) => row.value)).toEqual(["third"]);
});

it("handles many distinct valid prefixes without requiring a Rich marker", () => {
  const stub = Buffer.alloc(65_536);
  for (let at = 0; at + 16 <= stub.length; at += 16) {
    const key = at + 1;
    stub.writeUInt32LE((0x536e6144 ^ key) >>> 0, at);
    for (const offset of [4, 8, 12]) stub.writeUInt32LE(key, at + offset);
  }
  expect(
    source(read(peProvenanceFixture({ stub })), "pe_rich_header")?.status,
  ).toBe("absent");
  const valid = read(
    peProvenanceFixture({
      stub,
      rich: [{ product: 0x0104, build: 33145, count: 3 }],
    }),
  );
  expect(
    valid.findings
      .filter((row) => row.kind === "toolchain_record")
      .map((row) => row.value),
  ).toEqual(["product_id=0x0104 build=33145 count=3"]);
});

it("accepts a Rich header whose XOR key is the Rich marker value", () => {
  const bytes = peProvenanceFixture({
    rich: [{ product: 0x0104, build: 33145, count: 3 }],
  });
  for (let at = 0x80; at < 0x98; at += 4)
    bytes.writeUInt32LE(
      (bytes.readUInt32LE(at) ^ 0x5a5a1234 ^ 0x68636952) >>> 0,
      at,
    );
  bytes.writeUInt32LE(0x68636952, 0x9c);
  const report = read(bytes);
  expect(source(report, "pe_rich_header")?.status).toBe("read");
  expect(
    report.findings
      .filter((row) => row.kind === "toolchain_record")
      .map((row) => row.value),
  ).toEqual(["product_id=0x0104 build=33145 count=3"]);
});

it("bounds unterminated comment searches to each admitted section", () => {
  const values = ["vendor-one", "vendor-two", "vendor-three"];
  const image = elfProvenanceFixture(
    values.map((value) => ({
      name: ".comment",
      type: 1,
      data: Buffer.from(value, "latin1"),
    })),
  );
  const bytes = Buffer.concat([image, Buffer.alloc(1024 * 1024, 0x41)]);
  const search = vi.spyOn(bytes, "indexOf");
  try {
    const findings = read(bytes).findings.filter(
      (finding) => finding.source === "elf_comment",
    );
    expect(search.mock.calls.filter(([value]) => value === 0)).toEqual([]);
    expect(findings).toHaveLength(values.length);
    const table = bytes.readUInt32LE(32);
    for (const [index, value] of values.entries())
      expect(findings[index]?.location).toEqual({
        offset: bytes.readUInt32LE(table + (index + 1) * 40 + 16),
        bytes: value.length,
      });
  } finally {
    search.mockRestore();
  }
});

it("rejects a NUL outside an attribute subsection without searching the full image", () => {
  const attributes = armAttributesSection([{ tag: 5, text: "Cortex-A7" }]);
  const scope = 1 + 4 + Buffer.byteLength("aeabi") + 1;
  attributes.writeUInt32LE(attributes.readUInt32LE(scope + 1) - 1, scope + 1);
  const bytes = Buffer.concat([
    elfProvenanceFixture([
      { name: ".ARM.attributes", type: SHT_ARM_ATTRIBUTES, data: attributes },
    ]),
    Buffer.alloc(1024 * 1024, 0x41),
  ]);
  const search = vi.spyOn(bytes, "indexOf");
  try {
    const report = read(bytes);
    expect(search.mock.calls.filter(([value]) => value === 0)).toEqual([]);
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
    expect(
      report.findings.some((finding) => finding.name === "Tag_CPU_name"),
    ).toBe(false);
  } finally {
    search.mockRestore();
  }
});
