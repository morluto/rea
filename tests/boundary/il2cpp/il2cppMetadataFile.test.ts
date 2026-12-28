import {
  Il2cppMetadataFormatFailure,
  type Il2cppMetadataFailureReason,
} from "../../../src/il2cpp/Il2cppMetadataFormat.js";
import { describe, expect, it } from "vitest";
import {
  il2cppIndexWidth,
  readIl2cppMetadataSteps,
} from "../../../src/il2cpp/Il2cppMetadataFile.js";
import {
  FIXED_INDEX_WIDTHS,
  il2cppMetadataRecords,
} from "../../../src/il2cpp/Il2cppMetadataLayout.js";
import {
  readIl2cppMetadata,
  readIl2cppMetadataForLinking,
} from "../../fixtures/il2cpp/readers.js";
import {
  createIl2cppMetadataFixture,
  createLinkedIl2cppMetadataFixture,
  FIXTURE_IMAGES,
  fixtureImages,
  FIXTURE_METHODS,
  FIXTURE_FIELDS,
  FIXTURE_PROPERTIES,
  FIXTURE_EVENTS,
  FIXTURE_PARAMETERS,
  FIXTURE_STRING_LITERALS,
  FIXTURE_TYPES,
  fixtureRows,
  type Il2cppMetadataFixture,
} from "../../fixtures/il2cpp/metadata.js";

const failure = (
  bytes: Buffer,
  reader:
    | typeof readIl2cppMetadata
    | typeof readIl2cppMetadataForLinking = readIl2cppMetadata,
) => {
  try {
    reader(bytes);
  } catch (cause: unknown) {
    if (cause instanceof Il2cppMetadataFormatFailure) return cause;
    throw cause;
  }
  throw new Error("Expected the metadata to be rejected");
};

const rejects = (
  bytes: Buffer,
  reason: Il2cppMetadataFailureReason,
  kind: "unsupported" | "truncated" | "malformed" = "malformed",
) => {
  const rejected = failure(bytes);
  expect(rejected.reason).toBe(reason);
  expect(rejected.kind).toBe(kind);
  expect(rejected.message.startsWith(`${reason}: `)).toBe(true);
};

const mutated = (
  edit: (fixture: Il2cppMetadataFixture, bytes: Buffer) => void,
  fixture = createIl2cppMetadataFixture(),
) => {
  const bytes = Buffer.from(fixture.bytes);
  edit(fixture, bytes);
  return bytes;
};

const rejectEdited = (
  reason: Il2cppMetadataFailureReason,
  edit: Parameters<typeof mutated>[0],
) => rejects(mutated(edit), reason);

describe("IL2CPP global-metadata version 39", () => {
  it("yields through a large owner range before emitting its first parameter fact", () => {
    const fixture = createIl2cppMetadataFixture({
      wide: { fillerTypes: 0, genericContainers: 0, parameters: 65_000 },
    });
    const bytes = Buffer.from(fixture.bytes),
      total = fixture.section("parameters").count!;
    bytes.writeUInt16LE(
      total,
      fixture.record("methods", 2) + fixture.recordBytes.methods - 2,
    );
    let firstParameter = false,
      yieldsBeforeParameter = 0;
    const steps = readIl2cppMetadataSteps(bytes, {
      onRow: (row) => {
        if ("method" in row) firstParameter = true;
      },
    });
    for (;;) {
      const step = steps.next();
      if (step.done) break;
      if (!firstParameter) yieldsBeforeParameter++;
    }
    expect(firstParameter).toBe(true);
    expect(yieldsBeforeParameter).toBeGreaterThan(200);
  });
  it.each([-1, 0x7fffffff])(
    "rejects an invalid empty-literal sentinel %i",
    (sentinel) => {
      rejectEdited("index-out-of-range", (fixture, bytes) => {
        bytes.writeInt32LE(4, fixture.header("stringLiterals", "size"));
        bytes.writeInt32LE(1, fixture.header("stringLiterals", "count"));
        bytes.writeInt32LE(sentinel, fixture.section("stringLiterals").offset);
      });
    },
  );
  it.each([1, 2, 4] as const)(
    "decodes names, ranges and nesting with a %i-byte TypeIndex in about 1 KiB",
    (typeIndexWidth) => {
      const fixture = createIl2cppMetadataFixture({ typeIndexWidth });
      expect(fixture.bytes.length).toBeLessThan(1100);
      const decoded = readIl2cppMetadata(fixture.bytes);
      expect(decoded.magic).toBe(fixture.bytes.readUInt32LE(0));
      expect(decoded.metadata_version).toBe(39);
      expect(decoded.index_widths).toEqual({
        type_definition: 1,
        generic_container: 1,
        parameter: 1,
        type: typeIndexWidth,
        type_width_source: "interface-offsets-record",
      });
      expect(decoded.images).toEqual(FIXTURE_IMAGES);
      expect(decoded.types).toEqual(FIXTURE_TYPES);
      expect(decoded.methods).toEqual(FIXTURE_METHODS);
      expect(decoded.sections).toHaveLength(31);
      expect(decoded.sections[0]).toEqual({
        name: "stringLiterals",
        offset: 380,
        size: 12,
        count: 3,
      });
    },
  );

  it.each([
    [0, 1],
    [300, 2],
  ] as const)(
    "recovers the TypeIndex width from type records with %i generic containers and no interface offsets",
    (genericContainers, genericContainerWidth) => {
      const fixture = createIl2cppMetadataFixture({
        typeIndexWidth: 2,
        interfaceOffsets: false,
        wide: { fillerTypes: 0, genericContainers, parameters: 0 },
      });
      const decoded = readIl2cppMetadata(fixture.bytes);
      expect(decoded.index_widths.generic_container).toBe(
        genericContainerWidth,
      );
      expect(decoded.index_widths.type).toBe(2);
      expect(decoded.index_widths.type_width_source).toBe(
        "type-definition-record",
      );
      expect(decoded.methods).toEqual(FIXTURE_METHODS);
    },
  );

  it("accepts an empty section whose offset is inside an occupied section", () => {
    const bytes = mutated((fixture, target) => {
      const methods = fixture.section("methods");
      target.writeInt32LE(
        methods.offset + 3,
        fixture.header("windowsRuntimeStrings", "offset"),
      );
    });
    expect(readIl2cppMetadata(bytes).types).toEqual(FIXTURE_TYPES);
  });
});

describe("rejected IL2CPP global-metadata", () => {
  it("rejects an unrecognized magic and other versions as unsupported", () => {
    rejects(
      mutated((_, bytes) => bytes.writeUInt32LE(0x12345678, 0)),
      "unrecognized-magic",
      "unsupported",
    );
    for (const length of [4, 5, 6, 7])
      rejects(Buffer.alloc(length), "unrecognized-magic", "unsupported");
    rejects(
      mutated((_, bytes) => bytes.writeInt32LE(30, 4)),
      "unsupported-version",
      "unsupported",
    );
  });

  it("retains the decoder's signed interpretation of a complete high-bit version", () => {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32LE(0xfab11baf, 0);
    bytes.writeUInt32LE(0xffffffff, 4);
    const rejected = failure(bytes);
    expect(rejected.reason).toBe("unsupported-version");
    expect(rejected.kind).toBe("unsupported");
    expect(rejected.message).toContain("metadata version -1 is not supported");
  });

  it.each([4, 5, 6, 7])(
    "retains recognized magic and reports a %i-byte version prefix as truncated",
    (length) => {
      const bytes = Buffer.alloc(length);
      bytes.writeUInt32LE(0xfab11baf, 0);
      const rejected = failure(bytes);
      expect(rejected.reason).toBe("truncated-header");
      expect(rejected.kind).toBe("truncated");
      expect(rejected.message).toContain(
        "fewer than the 8-byte magic/version prefix",
      );
      expect(rejected.message).toContain("metadata version is unknown");
    },
  );

  it.each([
    ["a MethodDef row reused within one image", (first: number) => first],
    ["a token outside the MethodDef table", () => 0x0a000002],
    ["MethodDef row zero", () => 0x06000000],
  ])("refuses %s as malformed metadata before native linking", (_, token) => {
    const fixture = createLinkedIl2cppMetadataFixture({ version: 31 });
    const bytes = Buffer.from(fixture.bytes);
    const first = bytes.readUInt32LE(fixture.record("methods", 0) + 24);
    bytes.writeUInt32LE(token(first), fixture.record("methods", 1) + 24);
    expect(readIl2cppMetadata(bytes).methods).toHaveLength(
      readIl2cppMetadata(fixture.bytes).methods.length,
    );
    const rejected = failure(bytes, readIl2cppMetadataForLinking);
    expect(rejected).toMatchObject({
      reason: "invalid-method-definition-token",
      kind: "malformed",
      failure: { format: "il2cpp-metadata" },
    });
  });

  it("uses the same truncated-prefix classification before native linking", () => {
    const bytes = Buffer.alloc(7);
    bytes.writeUInt32LE(0xfab11baf, 0);
    const rejected = failure(bytes, readIl2cppMetadataForLinking);
    expect(rejected.reason).toBe("truncated-header");
    expect(rejected.kind).toBe("truncated");
    expect(rejected.message).toContain("metadata version is unknown");
  });

  it("rejects a truncated header and an unexpected header size", () => {
    rejects(
      createIl2cppMetadataFixture().bytes.subarray(0, 200),
      "truncated-header",
      "truncated",
    );
    rejectEdited("unexpected-header-size", (fixture, bytes) =>
      bytes.writeInt32LE(384, fixture.header("stringLiterals", "offset")),
    );
  });

  it("rejects sections outside the file or with negative fields", () => {
    rejectEdited("section-out-of-bounds", (fixture, bytes) =>
      bytes.writeInt32LE(bytes.length, fixture.header("methods", "size")),
    );
    rejectEdited("section-out-of-bounds", (fixture, bytes) =>
      bytes.writeInt32LE(-1, fixture.header("events", "count")),
    );
  });

  it("rejects overlapping occupied sections", () => {
    rejectEdited("section-overlap", (fixture, bytes) =>
      bytes.writeInt32LE(
        fixture.section("typeDefinitions").offset + 4,
        fixture.header("images", "offset"),
      ),
    );
  });

  it("rejects record sizes that disagree with counts or index widths", () => {
    rejectEdited("record-size-mismatch", (fixture, bytes) =>
      bytes.writeInt32LE(
        fixture.section("methods").count! + 1,
        fixture.header("methods", "count"),
      ),
    );
    rejectEdited("record-size-mismatch", (fixture, bytes) =>
      bytes.writeInt32LE(2, fixture.header("nestedTypes", "count")),
    );
    rejectEdited("record-size-mismatch", (fixture, bytes) =>
      bytes.writeInt32LE(0, fixture.header("methods", "count")),
    );
  });

  it("rejects an interfaceOffsets record that implies no valid TypeIndex width", () => {
    rejects(
      createIl2cppMetadataFixture({ interfaceOffsetRecordBytes: 7 }).bytes,
      "type-index-width",
    );
  });
});

describe("IL2CPP generic-container linking facts", () => {
  it.each([31, 39] as const)(
    "retains type argument counts and version %i container admission",
    (version) => {
      const fixture = createIl2cppMetadataFixture({
        version,
        genericOwners: true,
      });
      const { link } = readIl2cppMetadataForLinking(fixture.bytes);
      expect(link.genericTypeArgumentCounts[3]).toBe(1);
      expect(link.methodGenericContainer(4)).toBe(2);
      expect(link.typeGenericContainer(3)).toBe(version === 39 ? undefined : 0);
      expect(link.genericContainer(0)).toEqual(
        version === 39 ? undefined : { count: 1, parameterStart: 0 },
      );
      expect(link.typeGenericContainer(-1)).toBeUndefined();
      expect(link.genericContainer(-1)).toBeUndefined();
    },
  );

  it.each([31, 39] as const)(
    "keeps negative argument counts admissible to inventory but refuses version %i linking",
    (version) => {
      const bytes = createIl2cppMetadataFixture({
        version,
        genericTypeArgumentCounts: { 3: -1 },
      }).bytes;
      expect(readIl2cppMetadata(bytes).types[3]?.name).toBe("Größe");
      const rejected = failure(bytes, readIl2cppMetadataForLinking);
      expect(rejected.reason).toBe("index-out-of-range");
      expect(rejected.message).toContain("negative argument count -1");
    },
  );
});

describe("IL2CPP generic-container extents", () => {
  it("checks generic-container count against its fixed 16-byte records before resolving widths", () => {
    for (const [interfaceOffsets, count] of [
      [true, 1],
      [true, 300],
      [false, 300],
    ] as const) {
      const bytes = mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(
            count,
            fixture.header("genericContainers", "count"),
          ),
        createIl2cppMetadataFixture({ interfaceOffsets }),
      );
      for (const reader of [readIl2cppMetadata, readIl2cppMetadataForLinking]) {
        const rejected = failure(bytes, reader);
        expect(rejected.reason).toBe("record-size-mismatch");
        expect(rejected.message).toContain("genericContainers");
      }
    }
    const oneRecord = createIl2cppMetadataFixture({
      wide: { fillerTypes: 0, genericContainers: 1, parameters: 0 },
    });
    rejects(
      mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(1, fixture.header("genericContainers", "size")),
        oneRecord,
      ),
      "record-size-mismatch",
    );
    rejects(
      mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(0, fixture.header("genericContainers", "count")),
        oneRecord,
      ),
      "record-size-mismatch",
    );
  });

  it("retains width selection for empty and complete generic-container records", () => {
    const empty = readIl2cppMetadata(createIl2cppMetadataFixture().bytes);
    expect(empty.index_widths.generic_container).toBe(1);

    const one = readIl2cppMetadata(
      createIl2cppMetadataFixture({
        wide: { fillerTypes: 0, genericContainers: 1, parameters: 0 },
      }).bytes,
    );
    expect(one.index_widths.generic_container).toBe(1);

    const wide = readIl2cppMetadata(
      createIl2cppMetadataFixture({
        wide: { fillerTypes: 0, genericContainers: 300, parameters: 0 },
      }).bytes,
    );
    expect(wide.index_widths.generic_container).toBe(2);
  });
});

it("checks backing parameter records before widening method parameter indices", () => {
  const count = 300;
  const unbacked = mutated((fixture, bytes) =>
    bytes.writeInt32LE(count, fixture.header("parameters", "count")),
  );
  for (const reader of [readIl2cppMetadata, readIl2cppMetadataForLinking]) {
    const rejected = failure(unbacked, reader);
    expect(rejected.reason).toBe("record-size-mismatch");
    expect(rejected.message).toContain("section parameters");
  }

  const backed = createIl2cppMetadataFixture({
    wide: { fillerTypes: 0, genericContainers: 0, parameters: count },
  });
  const decoded = readIl2cppMetadata(backed.bytes);
  expect(decoded.index_widths.parameter).toBe(2);
  expect(decoded.parameters).toHaveLength(count);
  expect(decoded.methods).toHaveLength(FIXTURE_METHODS.length);
});

it.each(["interfaceOffsets", "typeDefinitions"] as const)(
  "rejects %s as width evidence when its declared records have no bytes",
  (name) => {
    const bytes = mutated(
      (fixture, bytes) => bytes.writeInt32LE(0, fixture.header(name, "size")),
      createIl2cppMetadataFixture({
        interfaceOffsets: name === "interfaceOffsets",
      }),
    );
    for (const reader of [readIl2cppMetadata, readIl2cppMetadataForLinking]) {
      const rejected = failure(bytes, reader);
      expect(rejected.reason).toBe("record-size-mismatch");
      expect(rejected.message).toContain(name);
    }
  },
);

describe("rejected IL2CPP metadata references", () => {
  it("rejects image, type, method and nested-type indices outside their tables", () => {
    rejectEdited("index-out-of-range", (fixture, bytes) =>
      bytes.writeUInt32LE(9, fixture.record("images", 1) + 9),
    );
    rejectEdited("index-out-of-range", (fixture, bytes) => {
      const at = fixture.record("typeDefinitions", 0) + 8 + 3 + 1 + 4 + 4;
      bytes.writeInt32LE(4, at);
    });
    rejectEdited("index-out-of-range", (fixture, bytes) =>
      bytes.writeUInt8(4, fixture.record("methods", 2) + 4),
    );
    rejectEdited("index-out-of-range", (fixture, bytes) =>
      bytes.writeInt32LE(4, fixture.section("nestedTypes").offset),
    );
  });

  it("rejects a type nested in two declaring types", () => {
    rejectEdited("nested-type-conflict", (fixture, bytes) => {
      const starts = fixture.record("typeDefinitions", 3) + 8 + 3 + 1 + 4;
      bytes.writeInt32LE(0, starts + 16);
      bytes.writeUInt16LE(1, starts + 32 + 8);
    });
  });

  it("rejects unterminated, out-of-range and non-UTF-8 strings", () => {
    rejectEdited("invalid-string", (fixture, bytes) =>
      bytes.writeInt32LE(
        fixture.section("strings").size,
        fixture.record("methods", 0),
      ),
    );
    rejectEdited("invalid-string", (fixture, bytes) =>
      bytes.writeInt32LE(
        fixture.section("strings").size - 1,
        fixture.header("strings", "size"),
      ),
    );
    rejectEdited("invalid-string", (fixture, bytes) =>
      bytes.writeUInt8(0xff, fixture.stringOffset("Update")),
    );
  });

  it("accepts a UTF-8 code-point boundary suffix and rejects a split code point", () => {
    const fixture = createIl2cppMetadataFixture({
      typeNames: { 0: "xéclair" },
    });
    const nameOffset = fixture.record("typeDefinitions", 0);
    const sourceOffset = fixture.bytes.readInt32LE(nameOffset);
    const validSuffix = Buffer.from(fixture.bytes);
    validSuffix.writeInt32LE(sourceOffset + 1, nameOffset);
    expect(readIl2cppMetadata(validSuffix).types[0]?.name).toBe("éclair");

    const splitCodePoint = Buffer.from(fixture.bytes);
    splitCodePoint.writeInt32LE(sourceOffset + 2, nameOffset);
    rejects(splitCodePoint, "invalid-string");
  });

  it("rejects nesting cycles and self-nesting", () => {
    rejectEdited("nested-type-conflict", (fixture, bytes) =>
      bytes.writeInt32LE(0, fixture.section("nestedTypes").offset),
    );
    rejects(
      createIl2cppMetadataFixture({ nestingCycle: true }).bytes,
      "nested-type-conflict",
    );
  });

  it("rejects methods whose declaring type disagrees with the owning type range", () => {
    rejectEdited("declaring-type-mismatch", (fixture, bytes) =>
      bytes.writeUInt8(3, fixture.record("methods", 1) + 4),
    );
  });
});

describe("IL2CPP index widths", () => {
  it("switches widths at the runtime's 255 and 65535 entry boundaries", () => {
    expect(
      [0, 255, 256, 65535, 65536].map((entries) => il2cppIndexWidth(entries)),
    ).toEqual([1, 1, 2, 2, 4]);
  });

  it.each([
    [{ type_definition: 2, generic_container: 2, type: 2 }, 39, [76, 36, 30]],
    [{}, "24.0", [104, 32, 56]],
    [{}, "24.1", [100, 40, 52]],
    [{}, 24, [92, 40, 32]],
    [{}, 29, [88, 40, 32]],
    [{}, 31, [88, 40, 36]],
  ] as const)("sizes the records of %j in layout %s", (widths, id, sizes) => {
    const { typeDefinitions, images, methods } = il2cppMetadataRecords(
      { ...FIXED_INDEX_WIDTHS, ...widths },
      id,
    );
    expect([typeDefinitions.bytes, images.bytes, methods.bytes]).toEqual(sizes);
  });
});

describe("IL2CPP global-metadata version 24 with a 272-byte header", () => {
  const layouts = ["24.0", "24.1"] as const;

  it.each(layouts)("reads the same rows from layout %s", (earlyLayout) => {
    const options = { propertiesAndEvents: true, genericOwners: true };
    const fixture = createIl2cppMetadataFixture({ ...options, earlyLayout });
    const { version_layout, sections, ...rows } = readIl2cppMetadata(
      fixture.bytes,
    );
    const { sections: _, ...expected } = readIl2cppMetadata(
      createIl2cppMetadataFixture({ ...options, version: 24 }).bytes,
    );
    expect(version_layout).toBe(earlyLayout);
    expect(sections[0]!.offset).toBe(272);
    expect(sections.slice(19, 22).map(({ name }) => name)).toEqual([
      "typeDefinitions",
      "rgctxEntries",
      "images",
    ]);
    expect(rows).toEqual(expected);
  });

  it("names the layout, not damage, when the records fit neither", () => {
    const fixture = createIl2cppMetadataFixture({ earlyLayout: "24.0" });
    rejects(
      mutated(
        (target, bytes) =>
          bytes.writeInt32LE(
            target.section("methods").size - 4,
            target.header("methods", "size"),
          ),
        fixture,
      ),
      "unsupported-layout",
      "unsupported",
    );
    rejects(fixture.bytes.subarray(0, 270), "truncated-header", "truncated");
  });

  it("rejects a header whose record table sizes fit both early layouts", () => {
    const fixture = createIl2cppMetadataFixture({ earlyLayout: "24.0" });
    const bytes = mutated((target, output) => {
      const recordTables = [
        "typeDefinitions",
        "images",
        "methods",
        "fields",
        "properties",
        "events",
        "parameters",
      ] as const;
      for (const table of recordTables) {
        output.writeInt32LE(0, target.header(table, "size"));
      }
    }, fixture);

    expect(failure(bytes)).toMatchObject({
      reason: "unsupported-layout",
      kind: "unsupported",
      message: expect.stringContaining("record tables of this file fit both"),
    });
  });
});

describe("IL2CPP global-metadata versions 29 and 31", () => {
  it.each([29, 31] as const)(
    "decodes version %i with fixed 4-byte indices and size-only headers",
    (version) => {
      const fixture = createIl2cppMetadataFixture({ version });
      const decoded = readIl2cppMetadata(fixture.bytes);
      expect(decoded.metadata_version).toBe(version);
      expect(decoded.magic).toBe(fixture.bytes.readUInt32LE(0));
      expect(decoded.index_widths).toEqual({
        type_definition: 4,
        generic_container: 4,
        parameter: 4,
        type: 4,
        type_width_source: "fixed-width-version",
      });
      expect(decoded.sections[0]).toEqual({
        name: "stringLiterals",
        offset: 256,
        size: 16,
        count: null,
      });
      expect(decoded.sections.every((section) => section.count === null)).toBe(
        true,
      );
      expect(decoded.images).toEqual(FIXTURE_IMAGES);
      expect(decoded.types).toEqual(FIXTURE_TYPES);
      expect(decoded.methods).toEqual(FIXTURE_METHODS);
    },
  );

  it("rejects method records sized for the other version", () => {
    for (const [built, labeled] of [
      [29, 31],
      [31, 29],
    ] as const)
      rejects(
        mutated(
          (_, bytes) => bytes.writeInt32LE(labeled, 4),
          createIl2cppMetadataFixture({ version: built }),
        ),
        "record-size-mismatch",
      );
  });

  it("rejects a version 29 header that does not end at the first section", () => {
    rejects(
      createIl2cppMetadataFixture({ version: 29 }).bytes.subarray(0, 200),
      "truncated-header",
      "truncated",
    );
    rejects(
      mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(380, fixture.header("stringLiterals", "offset")),
        createIl2cppMetadataFixture({ version: 29 }),
      ),
      "unexpected-header-size",
    );
  });

  it("rejects size-only sections that do not hold whole records", () => {
    rejects(
      mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(
            fixture.section("typeDefinitions").size - 1,
            fixture.header("typeDefinitions", "size"),
          ),
        createIl2cppMetadataFixture({ version: 31 }),
      ),
      "record-size-mismatch",
    );
  });

  it("applies the shared string and ownership checks", () => {
    const fixture = createIl2cppMetadataFixture({ version: 31 });
    rejects(
      mutated(
        (target, bytes) =>
          bytes.writeInt32LE(
            target.section("strings").size + 1,
            target.record("methods", 0),
          ),
        fixture,
      ),
      "invalid-string",
    );
    rejects(
      mutated(
        (target, bytes) =>
          bytes.writeInt32LE(3, target.record("methods", 1) + 4),
        fixture,
      ),
      "declaring-type-mismatch",
    );
  });
});

describe("IL2CPP metadata coverage checks", () => {
  it("rejects occupied sections that overlap the header", () => {
    rejects(
      mutated(
        (fixture, bytes) =>
          bytes.writeInt32LE(27, fixture.header("strings", "offset")),
        createIl2cppMetadataFixture({ version: 29 }),
      ),
      "section-out-of-bounds",
    );
  });

  it("rejects a method outside its declaring type's range", () => {
    rejectEdited("declaring-type-mismatch", (fixture, bytes) => {
      const starts = fixture.record("typeDefinitions", 3) + 8 + 3 + 1 + 4;
      bytes.writeUInt16LE(1, starts + 32);
    });
  });

  it("rejects images whose type ranges overlap", () => {
    rejectEdited("image-range-overlap", (fixture, bytes) =>
      bytes.writeUInt8(2, fixture.record("images", 1) + 8),
    );
  });

  it("preserves a leading byte order mark in names", () => {
    const fixture = createIl2cppMetadataFixture();
    const bytes = Buffer.from(fixture.bytes);
    const at = fixture.stringOffset("Add");
    bytes.set([0xef, 0xbb, 0xbf], at);
    expect(readIl2cppMetadata(bytes).methods[2]?.name).toBe("\ufeff");
  });
});

describe("IL2CPP version 39 wide indices", () => {
  it.each([
    [2, { fillerTypes: 300, genericContainers: 300, parameters: 300 }],
    [4, { fillerTypes: 65_540, genericContainers: 65_540, parameters: 65_540 }],
  ] as const)(
    "decodes %i-byte type-definition, generic-container and parameter indices",
    (width, wide) => {
      const decoded = readIl2cppMetadata(
        createIl2cppMetadataFixture({ wide }).bytes,
      );
      expect(decoded.index_widths).toMatchObject({
        type_definition: width,
        generic_container: width,
        parameter: width,
      });
      const rows = fixtureRows({ wide });
      expect(decoded.types).toEqual(rows.types);
      expect(decoded.methods).toEqual(rows.methods);
      expect(decoded.methods.at(-1)?.declaring_type).toBe(
        rows.types.length - 1,
      );
      expect(decoded.images).toEqual(FIXTURE_IMAGES);
    },
  );
});

describe("IL2CPP narrow index sentinels", () => {
  it.each([
    [1, undefined],
    [2, { fillerTypes: 300, genericContainers: 0, parameters: 0 }],
  ] as const)(
    "reads an empty image's all-ones %i-byte type start as -1",
    (width, wide) => {
      const options = {
        emptyImage: true,
        ...(wide === undefined ? {} : { wide }),
      };
      const decoded = readIl2cppMetadata(
        createIl2cppMetadataFixture(options).bytes,
      );
      expect(decoded.index_widths.type_definition).toBe(width);
      expect(decoded.images).toEqual(fixtureImages(options));
    },
  );
});

describe("IL2CPP metadata members and string literals", () => {
  it.each([
    { version: 24, typeIndexWidth: 4 },
    { version: 27, typeIndexWidth: 4 },
    { version: 29, typeIndexWidth: 4 },
    { version: 31, typeIndexWidth: 4 },
    { version: 39, typeIndexWidth: 1 },
    { version: 39, typeIndexWidth: 2 },
    { version: 39, typeIndexWidth: 4 },
  ] as const)(
    "decodes nonempty properties and events with distinct owners: %j",
    (options) => {
      const fixture = createIl2cppMetadataFixture({
        ...options,
        propertiesAndEvents: true,
      });
      const decoded = readIl2cppMetadata(fixture.bytes);
      expect(decoded.properties).toEqual(FIXTURE_PROPERTIES);
      expect(decoded.events).toEqual(FIXTURE_EVENTS);
      expect(fixture.section("properties").size).toBe(3 * 20);
      expect(fixture.section("events").size).toBe(
        2 * (20 + options.typeIndexWidth),
      );
    },
  );
  it.each([29, 31, 39] as const)(
    "pairs version %i members with their owners and keeps undecodable literals as bytes",
    (version) => {
      const decoded = readIl2cppMetadata(
        createIl2cppMetadataFixture({ version }).bytes,
      );
      expect(decoded.fields).toEqual(FIXTURE_FIELDS);
      expect(decoded.parameters).toEqual(FIXTURE_PARAMETERS);
      expect(decoded.properties).toEqual([]);
      expect(decoded.events).toEqual([]);
      expect(decoded.string_literals).toEqual(FIXTURE_STRING_LITERALS);
    },
  );

  it("rejects member ranges claimed twice or outside their table", () => {
    rejectEdited("declaring-type-mismatch", (fixture, bytes) => {
      const starts = fixture.record("typeDefinitions", 1) + 8 + 3 + 1 + 4;
      bytes.writeInt32LE(0, starts);
    });
    rejectEdited("index-out-of-range", (fixture, bytes) => {
      const starts = fixture.record("typeDefinitions", 1) + 8 + 3 + 1 + 4;
      bytes.writeInt32LE(2, starts);
    });
  });

  it("rejects string literals outside the literal data", () => {
    rejectEdited("index-out-of-range", (fixture, bytes) =>
      bytes.writeInt32LE(99, fixture.section("stringLiterals").offset + 4),
    );
  });
});

describe("IL2CPP global-metadata version 27", () => {
  it("decodes the version 29 record layout with version 27 section names", () => {
    const decoded = readIl2cppMetadata(
      createIl2cppMetadataFixture({ version: 27 }).bytes,
    );
    expect(decoded.metadata_version).toBe(27);
    expect(decoded.index_widths.type_width_source).toBe("fixed-width-version");
    expect(decoded.sections.slice(24, 28).map(({ name }) => name)).toEqual([
      "attributesInfo",
      "attributeTypes",
      "unresolvedVirtualCallParameterTypes",
      "unresolvedVirtualCallParameterRanges",
    ]);
    expect(decoded.images).toEqual(FIXTURE_IMAGES);
    expect(decoded.types).toEqual(FIXTURE_TYPES);
    expect(decoded.methods).toEqual(FIXTURE_METHODS);
  });
});

describe("IL2CPP global-metadata version 24", () => {
  it("decodes the 32-section header and five-type-index records", () => {
    const fixture = createIl2cppMetadataFixture({ version: 24 });
    const decoded = readIl2cppMetadata(fixture.bytes);
    expect(decoded.metadata_version).toBe(24);
    expect(decoded.sections).toHaveLength(32);
    expect(decoded.sections[0]?.offset).toBe(264);
    expect(decoded.sections[22]?.name).toBe("metadataUsageLists");
    expect(decoded.images).toEqual(FIXTURE_IMAGES);
    expect(decoded.types).toEqual(FIXTURE_TYPES);
    expect(decoded.methods).toEqual(FIXTURE_METHODS);
  });

  it("rejects version 24 records labeled as version 27", () => {
    rejects(
      mutated(
        (_, bytes) => bytes.writeInt32LE(27, 4),
        createIl2cppMetadataFixture({ version: 24 }),
      ),
      "unexpected-header-size",
    );
  });
});

it("keeps unsigned legacy literal lengths distinct from signed counted offsets", () => {
  const legacy = mutated(
    (fixture, bytes) => {
      bytes.writeUInt32LE(0xffffffff, fixture.section("stringLiterals").offset);
    },
    createIl2cppMetadataFixture({ version: 29 }),
  );
  expect(failure(legacy)).toMatchObject({
    reason: "index-out-of-range",
    message: expect.stringContaining("4294967295"),
  });

  const counted = mutated((fixture, bytes) => {
    bytes.writeInt32LE(-1, fixture.section("stringLiterals").offset);
  });
  expect(failure(counted)).toMatchObject({
    reason: "index-out-of-range",
    message: expect.stringContaining("[-1,"),
  });
});
