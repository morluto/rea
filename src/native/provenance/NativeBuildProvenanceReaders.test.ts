import {
  armAttributeScopeCases,
  armAttributeScopes,
} from "../../../tests/fixtures/armAttributeScopes.js";
import { readBinaryContainer } from "../../domain/native/readBinaryContainer.js";
import { describe, expect, it } from "vitest";
import {
  NATIVE_BUILD_PROVENANCE_FINDINGS,
  nativeBuildProvenanceFindingLimit,
  nativeBuildProvenanceSchema,
  type NativeBuildProvenance,
} from "../../domain/native/nativeBuildProvenance.js";
import { BinaryFormatFailure } from "../../domain/binaryContainer.js";
import {
  armAttributesSection,
  elfProvenanceFixture,
  machoProvenanceFixture,
  machoCommandsFixture,
  peProvenanceFixture,
} from "./NativeBuildProvenance.fixture.js";
import { classifyToolchainIdent } from "./ElfBuildProvenance.js";
import { readNativeBuildProvenance } from "./NativeBuildProvenanceReaders.js";

const read = (bytes: Buffer): NativeBuildProvenance =>
  nativeBuildProvenanceSchema.parse(
    readNativeBuildProvenance(bytes, {
      path: "/artifacts/image",
      sha256: "0".repeat(64),
      bytes: bytes.length,
    }),
  );

const source = (report: NativeBuildProvenance, name: string) =>
  report.sources.find((entry) => entry.source === name);

const comment = (...strings: string[]) =>
  Buffer.from(`\0${strings.join("\0")}\0`, "latin1");

const rodata = (...strings: string[]) =>
  Buffer.from(`${strings.join("\0")}\0`, "latin1");

const image = elfProvenanceFixture([
  {
    name: ".comment",
    type: 1,
    flags: 0x30,
    data: comment(
      "GCC: (Buildroot 2017.08) 4.9.4",
      "Linker: LLD 17.0.6",
      "GCC: (Buildroot 2017.08) 4.9.4",
    ),
  },
  {
    name: ".ARM.attributes",
    type: 0x70000003,
    data: armAttributesSection([
      { tag: 5, text: "Cortex-A9" },
      { tag: 6, number: 10 },
      { tag: 7, number: 0x41 },
      { tag: 9, number: 2 },
      { tag: 28, number: 1 },
      { tag: 30, number: 4 },
      { tag: 32, number: 1, text: "gnu" },
    ]),
  },
  {
    name: ".rodata",
    type: 1,
    flags: 0x2,
    data: rodata(
      "inflate 1.2.11 Copyright 1995-2017 Mark Adler ",
      "deflate 1.2.11 Copyright 1995-2017 Jean-loup Gailly and Mark Adler ",
      "OpenSSL 1.1.1w  11 Sep 2023",
      "Qt for Embedded Linux 4.8.5 does not support tool windows",
      "Qt 5.15.2 (arm-little_endian-ilp32-eabi-hardfloat static release build; by GCC 8.3.0)",
      "inflate 1.2.11 Copyright 1995-2017 Mark Adler ",
    ),
  },
]);

describe("ELF build provenance", () => {
  it("reports .comment toolchains, decoded Arm attributes, and catalog libraries", () => {
    const report = read(image);
    expect(report.format).toBe("elf");
    expect(report.architecture).toBe("arm");
    expect(source(report, "elf_comment")?.status).toBe("read");
    expect(source(report, "arm_attributes")?.status).toBe("read");
    expect(source(report, "pe_rich_header")?.status).toBe("not_applicable");
    const gcc = report.findings.filter(
      (row) => row.source === "elf_comment" && row.name === "GCC",
    );
    expect(gcc).toEqual([
      expect.objectContaining({
        kind: "compiler",
        version: "4.9.4",
        confidence: "observed",
        occurrences: 2,
      }),
    ]);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        kind: "linker",
        name: "LLD",
        version: "17.0.6",
      }),
    );
    const attribute = (name: string) =>
      report.findings.find((row) => row.name === name);
    expect(attribute("Tag_CPU_name")?.value).toBe("Cortex-A9");
    expect(attribute("Tag_CPU_arch")?.meaning).toBe("Armv7");
    expect(attribute("Tag_CPU_arch_profile")?.meaning).toBe("Application");
    expect(attribute("Tag_THUMB_ISA_use")?.meaning).toBe(
      "32-bit Thumb (Thumb-2)",
    );
    expect(attribute("Tag_ABI_VFP_args")?.meaning).toBe(
      "VFP registers (hard-float)",
    );
    expect(attribute("Tag_ABI_optimization_goals")?.meaning).toBe(
      "aggressive size",
    );
    expect(attribute("Tag_compatibility")?.value).toBe("1 gnu");
    const library = (name: string) =>
      report.findings.filter(
        (row) => row.kind === "library" && row.name === name,
      );
    expect(
      library("zlib").map((row) => [row.version, row.occurrences]),
    ).toEqual([
      ["1.2.11", 2],
      ["1.2.11", 1],
    ]);
    expect(library("OpenSSL")[0]).toMatchObject({
      version: "1.1.1w",
      confidence: "derived",
    });
    expect(
      library("Qt")
        .map((row) => row.version)
        .sort(),
    ).toEqual(["4.8.5", "5.15.2"]);
  });

  it("cites ranges that hold the reported text", () => {
    const report = read(image);
    for (const row of report.findings) {
      if (row.location === null || row.source === "arm_attributes") continue;
      const text = image.toString(
        "latin1",
        row.location.offset,
        row.location.offset + row.location.bytes,
      );
      expect(text.trim()).toBe(row.value);
    }
  });

  it("does not report .comment strings again from the version-string scan", () => {
    const report = read(image);
    expect(
      report.findings.filter(
        (row) => row.source === "version_strings" && row.kind === "compiler",
      ),
    ).toEqual([]);
  });
});

describe("ELF build provenance failures and limits", () => {
  it("keeps .comment findings when the attributes section is malformed", () => {
    const attributes = armAttributesSection([{ tag: 5, text: "Cortex-A7" }]);
    attributes.writeUInt32LE(0xffff, 1);
    const report = read(
      elfProvenanceFixture([
        { name: ".comment", type: 1, data: comment("GCC: (GNU) 12.2.0") },
        { name: ".ARM.attributes", type: 0x70000003, data: attributes },
      ]),
    );
    expect(source(report, "arm_attributes")).toMatchObject({
      status: "malformed",
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({ name: "GCC", version: "12.2.0" }),
    );
  });

  it("rejects an unknown attribute tag below 32 instead of guessing its width", () => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".ARM.attributes",
          type: 0x70000003,
          data: armAttributesSection([
            { tag: 5, text: "Cortex-M4" },
            { tag: 3, number: 1 },
          ]),
        },
      ]),
    );
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
    expect(report.findings.map((row) => row.value)).toContain("Cortex-M4");
  });

  it("marks Arm attributes not applicable and .comment absent on other machines", () => {
    const report = read(
      elfProvenanceFixture(
        [{ name: ".rodata", type: 1, data: rodata("libpng version 1.6.37") }],
        62,
      ),
    );
    expect(report.architecture).toBe("x86_64");
    expect(source(report, "elf_comment")?.status).toBe("absent");
    expect(source(report, "arm_attributes")?.status).toBe("not_applicable");
    expect(report.findings).toEqual([
      expect.objectContaining({ name: "libpng", version: "1.6.37" }),
    ]);
  });

  it("collects distinct findings up to the collection bound and counts the rest", () => {
    const strings = Array.from(
      { length: NATIVE_BUILD_PROVENANCE_FINDINGS.default_value + 7 },
      (_, index) => `libcurl/7.${String(index)}.0`,
    );
    const report = read(
      elfProvenanceFixture([
        {
          name: ".rodata",
          type: 1,
          data: rodata(...strings, strings[0] ?? ""),
        },
      ]),
    );
    expect(report.findings).toHaveLength(512);
    expect(report.coverage).toEqual({
      status: "partial",
      total_findings: NATIVE_BUILD_PROVENANCE_FINDINGS.default_value,
      omission_limits: [
        nativeBuildProvenanceFindingLimit(
          NATIVE_BUILD_PROVENANCE_FINDINGS.default_value,
        ),
      ],
      returned_findings: 512,
      offset: 0,
      limit: 512,
    });
    expect(report.omitted_findings).toBe(7);
    expect(report.findings[0]?.occurrences).toBe(2);
  });
});

describe("PE build provenance", () => {
  it("decodes the Rich header and linker version", () => {
    const report = read(
      peProvenanceFixture({
        linker: [14, 38],
        rich: [
          { product: 0x0104, build: 33145, count: 11 },
          { product: 0x0001, build: 0, count: 1380 },
        ],
        data: rodata("GCC: (GNU) 10-win32 20210110"),
      }),
    );
    expect(report.format).toBe("pe");
    expect(report.architecture).toBe("x86");
    expect(source(report, "pe_rich_header")?.status).toBe("read");
    expect(
      report.findings
        .filter((row) => row.kind === "toolchain_record")
        .map((row) => row.value),
    ).toEqual([
      "product_id=0x0104 build=33145 count=11",
      "product_id=0x0001 build=0 count=1380",
    ]);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ kind: "linker", version: "14.38" }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        kind: "compiler",
        source: "version_strings",
        name: "GCC",
        version: "10",
      }),
    );
  });

  it("reports an absent Rich header", () => {
    const report = read(peProvenanceFixture({}));
    expect(source(report, "pe_rich_header")?.status).toBe("absent");
    expect(source(report, "pe_linker_version")?.status).toBe("read");
  });
});

describe("Mach-O build provenance", () => {
  it("decodes LC_BUILD_VERSION platform, versions, and tools", () => {
    const report = read(
      machoProvenanceFixture({
        platform: 1,
        minos: 0x000d0000,
        sdk: 0x000e0200,
        tools: [{ tool: 3, version: 0x04640100 }],
      }),
    );
    expect(report.format).toBe("mach-o");
    expect(report.architecture).toBe("arm64");
    expect(source(report, "macho_build_version")?.status).toBe("read");
    const values = Object.fromEntries(
      report.findings.map((row) => [row.name, row.value]),
    );
    expect(values).toMatchObject({
      platform: "1",
      minos: "13.0.0",
      sdk: "14.2.0",
      ld: "ld 1124.1.0",
    });
  });

  it("reports a tool list that overruns its command as malformed", () => {
    const report = read(
      machoProvenanceFixture({
        platform: 1,
        minos: 0,
        sdk: 0,
        tools: [],
        declaredTools: 4,
      }),
    );
    expect(source(report, "macho_build_version")?.status).toBe("malformed");
  });
});

it("rejects data that is not an ELF, PE, or thin Mach-O image", () => {
  expect(() =>
    readNativeBuildProvenance(Buffer.from("not a binary image at all"), {
      path: "/artifacts/text",
      sha256: "0".repeat(64),
      bytes: 25,
    }),
  ).toThrow(BinaryFormatFailure);
});

it("classifies toolchain identification strings", () => {
  expect(
    classifyToolchainIdent("Ubuntu clang version 14.0.0-1ubuntu1"),
  ).toEqual({
    kind: "compiler",
    name: "Clang",
    version: "14.0.0-1ubuntu1",
  });
  expect(
    classifyToolchainIdent("rustc version 1.70.0 (90c541806 2023-05-31)"),
  ).toEqual({
    kind: "compiler",
    name: "rustc",
    version: "1.70.0",
  });
  expect(classifyToolchainIdent("Intel(R) C++ Compiler")).toMatchObject({
    name: "unclassified toolchain ident",
    version: null,
  });
});

it("reads every same-named ELF provenance section and retains incomplete siblings", () => {
  const sections = [
    { name: ".comment", type: 1, data: comment("GCC: (GNU) 12.2.0") },
    { name: ".comment", type: 1, data: comment("clang version 18.1.0") },
    {
      name: ".ARM.attributes",
      type: 0x70000003,
      data: armAttributesSection([{ tag: 7, number: 65 }]),
    },
    {
      name: ".ARM.attributes",
      type: 0x70000003,
      data: armAttributesSection([{ tag: 7, number: 77 }]),
    },
  ];
  const report = read(elfProvenanceFixture(sections));
  expect(
    report.findings
      .filter((finding) => finding.source === "elf_comment")
      .map((finding) => finding.name),
  ).toEqual(["GCC", "Clang"]);
  expect(
    report.findings
      .filter((finding) => finding.name === "Tag_CPU_arch_profile")
      .map((finding) => finding.meaning),
  ).toEqual(["Application", "Microcontroller"]);
  expect(
    report.findings.filter((finding) => finding.source === "version_strings"),
  ).toEqual([]);
  expect(source(report, "elf_comment")?.status).toBe("read");
  expect(source(report, "arm_attributes")?.status).toBe("read");
  const partial = read(
    elfProvenanceFixture([
      ...sections,
      {
        name: ".comment",
        type: 1,
        flags: 0x800,
        data: Buffer.from("compressed"),
      },
      { name: ".ARM.attributes", type: 0x70000003, data: Buffer.from("bad") },
    ]),
  );
  expect(source(partial, "elf_comment")?.status).toBe("not_examined");
  expect(source(partial, "arm_attributes")?.status).toBe("malformed");
  expect(partial.findings).toEqual(report.findings);
  expect(partial.coverage.status).toBe("partial");
});

it.each([65, 82, 77, 83, 65601])(
  "preserves the complete numeric Arm CPU profile %s",
  (number) => {
    const report = read(
      elfProvenanceFixture([
        {
          name: ".ARM.attributes",
          type: 0x70000003,
          data: armAttributesSection([{ tag: 7, number }]),
        },
      ]),
    );
    const meanings: Record<number, string> = {
      65: "Application",
      82: "Real-time",
      77: "Microcontroller",
      83: "Application or Real-time (classic programmer's model)",
    };
    expect(
      report.findings.find(
        (finding) => finding.name === "Tag_CPU_arch_profile",
      ),
    ).toMatchObject({
      value: String(number),
      meaning: meanings[number] ?? null,
    });
  },
);

it.each([
  { name: "ordinary", raw: [0xe5, 0x8e, 0x26], value: "624485" },
  { name: "in-width padding", raw: [0x80, 0], value: "0" },
  {
    name: "maximum safe integer",
    raw: [...Array<number>(7).fill(0xff), 0x0f],
    value: "9007199254740991",
  },
])("reads $name Arm attribute integers", ({ raw, value }) => {
  const report = read(
    elfProvenanceFixture([
      {
        name: ".ARM.attributes",
        type: 0x70000003,
        data: armAttributesSection([{ tag: 7, raw }]),
      },
    ]),
  );
  expect(source(report, "arm_attributes")?.status).toBe("read");
  expect(
    report.findings.find((row) => row.name === "Tag_CPU_arch_profile"),
  ).toMatchObject({ value, meaning: null });
});

it.each([
  { name: "eleven-byte zero", raw: [...Array<number>(10).fill(0x80), 0] },
  { name: "truncated integer", raw: [0x80] },
  { name: "above safe integer", raw: [...Array<number>(7).fill(0x80), 0x10] },
])("preserves malformed coverage for $name Arm attributes", ({ raw }) => {
  const report = read(
    elfProvenanceFixture([
      {
        name: ".ARM.attributes",
        type: 0x70000003,
        data: armAttributesSection([{ tag: 7, raw }]),
      },
    ]),
  );
  expect(source(report, "arm_attributes")?.status).toBe("malformed");
  expect(
    report.findings.some((row) => row.name === "Tag_CPU_arch_profile"),
  ).toBe(false);
  expect(report.coverage.status).toBe("partial");
});

it("decodes provenance during one shared Mach-O walk with exact file locations", () => {
  const built = machoProvenanceFixture({
    platform: 1,
    minos: 0x0d0000,
    sdk: 0x0e0000,
    tools: [{ tool: 1, version: 0x0f0000 }],
  });
  const min = Buffer.alloc(8);
  min.writeUInt32LE(0x0d0000);
  min.writeUInt32LE(0x0e0000, 4);
  const bytes = machoCommandsFixture(
    [
      { command: 0x32, body: built.subarray(40, 64) },
      { command: 0x24, body: min },
    ],
    0x01000007,
  );
  for (const image of [bytes, Buffer.from(bytes).swap32()]) {
    const visits: number[] = [];
    readBinaryContainer(
      image,
      "inspect_native_build_provenance",
      undefined,
      ({ fileOffset, cpuType }) => {
        expect(cpuType).toBe(0x01000007);
        visits.push(fileOffset);
      },
    );
    expect(visits).toEqual([32, 64]);
    const report = read(image);
    expect(
      report.findings.find((finding) => finding.name === "clang")?.location,
    ).toEqual({ offset: 56, bytes: 8 });
    expect(
      report.findings.find(
        (finding) => finding.name === "macOS minimum version",
      )?.location,
    ).toEqual({ offset: 72, bytes: 8 });
  }
  const malformed = machoCommandsFixture(
    [
      { command: 0x32, body: Buffer.alloc(8) },
      { command: 0x24, body: min },
    ],
    0x01000007,
  );
  const partial = read(malformed);
  expect(source(partial, "macho_build_version")?.status).toBe("malformed");
  expect(
    partial.findings.some(
      (finding) => finding.name === "macOS minimum version",
    ),
  ).toBe(true);
  expect(partial.coverage.status).toBe("partial");
});

it("uses the parsed PE optional-header offset after a shifted DOS stub", () => {
  const image = peProvenanceFixture({
    stub: Buffer.alloc(256),
    linker: [14, 38],
    rich: [{ product: 260, build: 33145, count: 3 }],
  });
  const report = read(image);
  expect(
    report.findings.find((finding) => finding.source === "pe_linker_version")
      ?.location,
  ).toEqual({ offset: image.readUInt32LE(0x3c) + 26, bytes: 2 });
  expect(
    report.findings.some(
      (finding) => finding.value === "product_id=0x0104 build=33145 count=3",
    ),
  ).toBe(true);
});

it("counts shared physical ELF metadata once without hiding unreadable siblings", () => {
  const sections = [
    { name: ".comment", type: 1, data: comment("GCC: (GNU) 12.2.0") },
    ...Array.from({ length: 20 }, () => ({
      name: ".comment",
      type: 1,
      data: Buffer.alloc(0),
    })),
    { name: ".comment", type: 1, data: comment("GCC: (GNU) 12.2.0") },
    {
      name: ".ARM.attributes",
      type: 0x70000003,
      data: armAttributesSection([{ tag: 7, number: 65 }]),
    },
    ...Array.from({ length: 20 }, () => ({
      name: ".ARM.attributes",
      type: 0x70000003,
      data: Buffer.alloc(0),
    })),
    {
      name: ".ARM.attributes",
      type: 0x70000003,
      data: armAttributesSection([{ tag: 7, number: 77 }]),
    },
    { name: ".ARM.attributes", type: 0x70000003, data: Buffer.from("bad") },
    { name: ".rodata", type: 1, data: rodata("", "libcurl/8.5.0") },
  ];
  const bytes = elfProvenanceFixture(sections);
  const table = bytes.readUInt32LE(32);
  const duplicate = (from: number, to: number) => {
    const source = table + (from + 1) * 40,
      target = table + (to + 1) * 40;
    bytes.writeUInt32LE(bytes.readUInt32LE(source + 16), target + 16);
    bytes.writeUInt32LE(bytes.readUInt32LE(source + 20), target + 20);
  };
  for (let index = 1; index <= 20; index++) duplicate(0, index);
  for (let index = 23; index <= 42; index++) duplicate(22, index);
  bytes.writeUInt32LE(0x800, table + 2 * 40 + 8);
  const report = read(bytes);
  expect(
    report.findings.find(
      (row) => row.source === "elf_comment" && row.name === "GCC",
    )?.occurrences,
  ).toBe(2);
  expect(
    report.findings.find(
      (row) => row.name === "Tag_CPU_arch_profile" && row.value === "65",
    )?.occurrences,
  ).toBe(1);
  expect(
    report.findings.some(
      (row) => row.name === "Tag_CPU_arch_profile" && row.value === "77",
    ),
  ).toBe(true);
  expect(
    report.findings
      .filter((row) => row.source === "version_strings")
      .map((row) => row.name),
  ).toEqual(["libcurl"]);
  expect(source(report, "elf_comment")?.status).toBe("not_examined");
  expect(source(report, "arm_attributes")?.status).toBe("malformed");
  expect(report.coverage.status).toBe("partial");
});

describe("shared AEABI framing", () => {
  it.each(armAttributeScopeCases)(
    "preserves earlier facts and reports $name coverage",
    ({ valid, tail }) => {
      const report = read(
        elfProvenanceFixture([
          {
            name: ".ARM.attributes",
            type: 0x70000003,
            data: armAttributeScopes(tail),
          },
        ]),
      );
      expect(source(report, "arm_attributes")?.status).toBe(
        valid ? "read" : "malformed",
      );
      expect(
        report.findings
          .filter((row) => row.source === "arm_attributes")
          .map((row) => [row.name, row.value]),
      ).toEqual([
        ["Tag_CPU_arch", "10"],
        ["Tag_CPU_arch_profile", "65"],
      ]);
    },
  );

  it("keeps a readable vendor's facts when a later vendor is malformed", () => {
    const attributes = Buffer.concat([
      armAttributeScopes([]),
      Buffer.from([8, 0, 0, 0, 98, 97, 100, 33]),
    ]);
    const report = read(
      elfProvenanceFixture([
        { name: ".ARM.attributes", type: 0x70000003, data: attributes },
      ]),
    );
    expect(source(report, "arm_attributes")?.status).toBe("malformed");
    expect(
      report.findings.some(
        (row) => row.name === "Tag_CPU_arch" && row.value === "10",
      ),
    ).toBe(true);
  });
});
