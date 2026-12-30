import { expect, it } from "vitest";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntriesWithFailure } from "../../tests/fixtures/artifactEntries.js";
import {
  dotnetResourcesFile,
  resourceBytes,
  resourceDecimal,
  resourceInt32,
  resourceNull,
  resourceSerialized,
  resourceStream,
  resourceString,
  type DotnetResourceFixtureValue,
} from "../../tests/fixtures/dotnetResources.js";
import {
  DEFAULT_DOTNET_RESOURCES_READER_LIMITS,
  type DotnetResourcesReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { DotnetResourcesArtifactReader } from "./DotnetResourcesArtifactReader.js";

const inspect = async (
  bytes: Buffer,
  limits?: Partial<DotnetResourcesReaderLimits>,
) => {
  const path = await createTestTempFile(
    "rea-dotnet-resources-",
    "Strings.resources",
    bytes,
  );
  const reader = new DotnetResourcesArtifactReader(path, undefined, {
    ...DEFAULT_DOTNET_RESOURCES_READER_LIMITS,
    ...limits,
  });
  return readArtifactEntriesWithFailure(reader);
};

const BAML = Buffer.concat([
  Buffer.of(0x0c, 0, 0, 0),
  Buffer.from("MSBAML", "utf16le"),
]);

it("lists every resource with its payload bytes and decoded value", async () => {
  const result = await inspect(
    dotnetResourcesFile({
      "views/main.baml": resourceStream(BAML),
      "Strings.Title": resourceString("Grüße"),
      icon: resourceBytes(Buffer.of(0x89, 0x50, 0x4e, 0x47)),
      Answer: resourceInt32(42),
      Price: resourceDecimal(1999n, 2),
      Missing: resourceNull(),
    }),
  );
  expect(result.failure).toBeUndefined();
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(result.entries.map(({ path }) => path).sort()).toEqual([
    "Answer",
    "Missing",
    "Price",
    "Strings.Title",
    "icon",
    "views/main.baml",
  ]);
  expect(result.contents.get("views/main.baml")?.equals(BAML)).toBe(true);
  expect(result.contents.get("Strings.Title")?.toString("utf8")).toBe("Grüße");
  expect(
    result.contents.get("icon")?.equals(Buffer.of(0x89, 0x50, 0x4e, 0x47)),
  ).toBe(true);
  expect(result.contents.get("Answer")?.equals(Buffer.of(42, 0, 0, 0))).toBe(
    true,
  );
  expect(result.contents.get("Missing")?.equals(Buffer.alloc(0))).toBe(true);

  const metadata = (path: string) =>
    result.entries.find((entry) => entry.path === path)?.formatMetadata;
  expect(metadata("views/main.baml")).toMatchObject({
    kind: "dotnet-resources-entry",
    resource_name: "views/main.baml",
    value_kind: "stream",
    type_code: 0x21,
    type_code_name: "Stream",
    user_type_name: null,
    value: null,
    name_hash_matches: true,
  });
  expect(metadata("Price")).toMatchObject({
    value_kind: "scalar",
    type_code_name: "Decimal",
    value: "19.99",
  });
  expect(result.entries.find(({ path }) => path === "icon")).toMatchObject({
    kind: "file",
    declaredSize: 4,
    executable: null,
    encrypted: false,
  });
  expect(result.metadata).toEqual({
    kind: "dotnet-resources",
    manager_header_version: 1,
    reader_type: expect.stringContaining("System.Resources.ResourceReader"),
    resource_set_type: "System.Resources.RuntimeResourceSet",
    set_version: 2,
    resource_count: 6,
    type_names: [],
    name_hash_mismatches: 0,
    name_hashes_sorted: true,
  });
});

it("lists serialized objects by type name without deserializing them", async () => {
  const result = await inspect(
    dotnetResourcesFile({
      point: resourceSerialized(
        "Contoso.Point, Contoso, Version=1.0.0.0",
        Buffer.of(0, 1, 0, 0, 0, 0xff),
      ),
    }),
  );
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]?.formatMetadata).toMatchObject({
    value_kind: "serialized",
    type_code: 0x40,
    user_type_name: "Contoso.Point, Contoso, Version=1.0.0.0",
  });
  expect(
    result.contents.get("point")?.equals(Buffer.of(0, 1, 0, 0, 0, 0xff)),
  ).toBe(true);
  expect(result.coverage).toEqual([
    {
      status: "complete",
      limitations: [
        "1 value(s) are serialized objects; their bytes are listed by type name and never deserialized.",
      ],
    },
  ]);
  expect(result.metadata?.type_names).toEqual([
    "Contoso.Point, Contoso, Version=1.0.0.0",
  ]);
});

it.each([
  ["Int32", resourceInt32(42)],
  ["string", resourceString("value")],
  ["null", resourceNull()],
  ["bytes", resourceBytes(Buffer.from("DATA"))],
  ["stream", resourceStream(Buffer.from("DATA"))],
] as const)(
  "reports bytes after a %s encoding as unknown",
  async (_name, value) => {
    const original = dotnetResourcesFile({ a: value });
    const control = await inspect(original);
    expect(control.coverage).toEqual([{ status: "complete", limitations: [] }]);
    for (const tail of [Buffer.from("HIDDEN"), Buffer.alloc(6)]) {
      const result = await inspect(Buffer.concat([original, tail]));
      expect(result.failure).toBeUndefined();
      expect(result.contents.size).toBe(control.contents.size);
      for (const [path, bytes] of control.contents)
        expect(result.contents.get(path)?.equals(bytes)).toBe(true);
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `6 byte(s) in 1 range(s), the first at offset ${String(original.length)}, lie outside every resource value encoding and were not exposed as entries.`,
          ],
        },
      ]);
    }
  },
);

it.each([0, 5])(
  "reports a data-section gap at relative offset %i",
  async (at) => {
    const original = dotnetResourcesFile({
      a: resourceInt32(42),
      b: resourceInt32(7),
    });
    const start = original.length - 10;
    const bytes = Buffer.concat([
      original.subarray(0, start + at),
      Buffer.from("HIDDEN"),
      original.subarray(start + at),
    ]);
    for (const [name, offset] of [
      ["a", 0],
      ["b", 5],
    ] as const) {
      const field =
        bytes.indexOf(
          Buffer.concat([Buffer.of(2), Buffer.from(name, "utf16le")]),
        ) + 3;
      bytes.writeInt32LE(offset + (offset >= at ? 6 : 0), field);
    }
    const result = await inspect(bytes);
    const control = await inspect(original);
    expect(result.contents.size).toBe(control.contents.size);
    for (const [path, bytes] of control.contents)
      expect(result.contents.get(path)?.equals(bytes)).toBe(true);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `6 byte(s) in 1 range(s), the first at offset ${String(start + at)}, lie outside every resource value encoding and were not exposed as entries.`,
        ],
      },
    ]);
  },
);

it("keeps shared data offsets complete without counting their bytes twice", async () => {
  const bytes = dotnetResourcesFile({
    a: resourceInt32(42),
    b: resourceInt32(7),
  });
  const field = bytes.indexOf(Buffer.of(2, 0x62, 0)) + 3;
  bytes.writeInt32LE(0, field);
  const result = await inspect(bytes.subarray(0, bytes.length - 5));
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(result.contents.get("a")?.equals(Buffer.of(42, 0, 0, 0))).toBe(true);
  expect(result.contents.get("b")?.equals(result.contents.get("a")!)).toBe(
    true,
  );
});

it("counts separate data gaps once and reports the first absolute offset", async () => {
  const original = dotnetResourcesFile({
    a: resourceInt32(1),
    b: resourceInt32(2),
  });
  const start = original.length - 10;
  const bytes = Buffer.concat([
    original.subarray(0, start),
    Buffer.from("XX"),
    original.subarray(start, start + 5),
    Buffer.from("YYY"),
    original.subarray(start + 5),
    Buffer.from("ZZZZ"),
  ]);
  for (const [name, offset] of [
    ["a", 2],
    ["b", 10],
  ] as const) {
    const field =
      bytes.indexOf(
        Buffer.concat([Buffer.of(2), Buffer.from(name, "utf16le")]),
      ) + 3;
    bytes.writeInt32LE(offset, field);
  }
  const result = await inspect(bytes);
  expect(result.contents.get("a")?.equals(Buffer.of(1, 0, 0, 0))).toBe(true);
  expect(result.contents.get("b")?.equals(Buffer.of(2, 0, 0, 0))).toBe(true);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `9 byte(s) in 3 range(s), the first at offset ${String(start)}, lie outside every resource value encoding and were not exposed as entries.`,
      ],
    },
  ]);
});

const sectionFields = (bytes: Buffer, resources: number) => {
  const dataPointer = bytes.indexOf(Buffer.of(2, 0x61, 0)) - 4;
  return {
    dataPointer,
    positions: dataPointer - resources * 4,
    names: dataPointer + 4,
  };
};

it("reports a name record that the hash table no longer lists", async () => {
  const bytes = dotnetResourcesFile({
    a: resourceInt32(1),
    b: resourceInt32(1),
  });
  expect((await inspect(bytes)).coverage).toEqual([
    { status: "complete", limitations: [] },
  ]);
  const { positions, names } = sectionFields(bytes, 2);
  const listed = [0, 1].find(
    (index) => bytes.readInt32LE(positions + index * 4) === 0,
  )!;
  bytes.writeInt32LE(0, positions + (1 - listed) * 4);
  const shared = names + 3;
  const lastValue = bytes.length - 5;
  bytes.writeInt32LE(0, shared);
  const result = await inspect(bytes.subarray(0, lastValue));
  expect([...new Set(result.entries.map(({ path }) => path))]).toEqual(["a"]);
  expect(result.coverage[0]?.status).toBe("unknown");
  expect(result.coverage[0]?.limitations.at(-1)).toBe(
    `7 byte(s) in 1 range(s) of the name section, the first at offset ${String(names + 7)}, belong to no name the hash table lists; resources they name may be missing from the entries.`,
  );
});

it("reports bytes between the last name record and the data section", async () => {
  const original = dotnetResourcesFile({ a: resourceInt32(1) });
  const { dataPointer, names } = sectionFields(original, 1);
  const bytes = Buffer.concat([
    original.subarray(0, names + 7),
    Buffer.from("HIDDEN"),
    original.subarray(names + 7),
  ]);
  bytes.writeInt32LE(original.readInt32LE(dataPointer) + 6, dataPointer);
  const result = await inspect(bytes);
  expect(result.contents.get("a")?.equals(Buffer.of(1, 0, 0, 0))).toBe(true);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `6 byte(s) in 1 range(s) of the name section, the first at offset ${String(names + 7)}, belong to no name the hash table lists; resources they name may be missing from the entries.`,
      ],
    },
  ]);

  bytes.writeInt32LE(9999, names + 3);
  expect((await inspect(bytes)).coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 name table record(s) are malformed or point outside the data section.",
      ],
    },
  ]);
});

it.each([
  resourceSerialized("Contoso.Point", Buffer.from("DATA")),
  { type: 0x22, payload: Buffer.from("DATA") },
])(
  "retains an opaque value through EOF with complete coverage",
  async (value) => {
    const result = await inspect(
      Buffer.concat([dotnetResourcesFile({ a: value }), Buffer.from("HIDDEN")]),
    );
    expect(result.failure).toBeUndefined();
    expect(result.coverage[0]?.status).toBe("complete");
    expect(result.contents.get("a")?.toString("utf8")).toBe("DATAHIDDEN");
    expect(result.coverage[0]?.limitations.join(" ")).not.toContain(
      "outside every resource",
    );
  },
);

it("reports data after an empty resource set", async () => {
  const original = dotnetResourcesFile({});
  expect((await inspect(original)).coverage[0]?.status).toBe("complete");
  const result = await inspect(
    Buffer.concat([original, Buffer.from("HIDDEN")]),
  );
  expect(result.entries).toEqual([]);
  expect(result.coverage[0]).toEqual({
    status: "unknown",
    limitations: [
      `6 byte(s) in 1 range(s), the first at offset ${String(original.length)}, lie outside every resource value encoding and were not exposed as entries.`,
    ],
  });
});

it("omits names that are not safe paths and leaves coverage unknown", async () => {
  const resources: Record<string, DotnetResourceFixtureValue> = {
    "../escape": resourceInt32(1),
    "/absolute": resourceInt32(2),
    kept: resourceInt32(3),
  };
  const result = await inspect(dotnetResourcesFile(resources));
  expect(result.entries.map(({ path }) => path)).toEqual(["kept"]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: ["2 resource name(s) cannot be represented as safe paths."],
    },
  ]);
});

it("reports names whose stored hash ResourceReader would not find", async () => {
  const bytes = dotnetResourcesFile({
    alpha: resourceInt32(1),
    beta: resourceInt32(2),
  });
  const tableStart = bytes.indexOf(Buffer.from("PAD"));
  const aligned = tableStart + ((8 - (tableStart % 8)) % 8);
  const first = bytes.readInt32LE(aligned);
  bytes.writeInt32LE(bytes.readInt32LE(aligned + 4), aligned);
  bytes.writeInt32LE(first, aligned + 4);

  const result = await inspect(bytes);
  expect(result.entries).toHaveLength(2);
  expect(
    result.entries.every(
      ({ formatMetadata }) =>
        formatMetadata?.kind === "dotnet-resources-entry" &&
        !formatMetadata.name_hash_matches,
    ),
  ).toBe(true);
  expect(result.metadata).toMatchObject({
    name_hash_mismatches: 2,
    name_hashes_sorted: false,
  });
  expect(result.coverage[0]?.limitations).toEqual([
    "2 resource name hash(es) differ from the stored hash table; ResourceReader lookups by those names fail.",
    "The name hash table is not sorted; ResourceReader binary searches can miss names.",
  ]);
});

it("skips a value that overruns its data and keeps the others", async () => {
  const bytes = dotnetResourcesFile({
    a: resourceBytes(Buffer.of(1, 2, 3)),
    b: resourceInt32(7),
  });
  const payloadLength = bytes.indexOf(Buffer.of(0x20, 3, 0, 0, 0)) + 1;
  bytes.writeInt32LE(100, payloadLength);
  const result = await inspect(bytes);
  expect(result.entries.map(({ path }) => path)).toEqual(["b"]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: ["1 resource value(s) are malformed or overrun their data."],
    },
  ]);
});

it("grows its header read for a type table past the first read", async () => {
  const typeName = `Contoso.${"Large".repeat(20_000)}`;
  const result = await inspect(
    dotnetResourcesFile({ big: resourceSerialized(typeName, Buffer.of(1)) }),
  );
  expect(result.failure).toBeUndefined();
  expect(result.entries[0]?.formatMetadata).toMatchObject({
    user_type_name: typeName,
  });
});

it("refuses a set over its resource count or header bytes", async () => {
  const bytes = dotnetResourcesFile({
    a: resourceInt32(1),
    b: resourceInt32(2),
  });
  const count = await inspect(bytes, { resource_count: 1 });
  expect(count.entries).toEqual([]);
  expect(count.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_resources.resource_count",
      effective_value: 1,
      required_value: 2,
    },
  });
  const header = await inspect(bytes, { header_bytes: 32 });
  expect(header.failure).toMatchObject({
    reason: "limit",
    readerLimit: { parameter: "artifact_limits.dotnet_resources.header_bytes" },
  });
});

it("reports a truncated type past the initial header read using the file extent", async () => {
  const readerType = "R".repeat(65537);
  const bytes = dotnetResourcesFile({}, { readerType });
  const end = bytes.indexOf(readerType) + readerType.length;
  const result = await inspect(bytes.subarray(0, end - 1));
  expect(result.entries).toEqual([]);
  expect(result.failure).toMatchObject({
    reason: "truncated",
    parseFailure: {
      field: "Resource reader type",
      extent: { availableBytes: end - 1, requiredBytes: end },
    },
  });
});

it("bounds names that several table entries share and keeps the prefix", async () => {
  const bytes = dotnetResourcesFile({
    xa: resourceInt32(1),
    xb: resourceInt32(2),
    xc: resourceInt32(3),
    xd: resourceInt32(4),
  });
  const dataField = bytes.indexOf(Buffer.of(0x04, 0x78, 0x00)) - 4;
  const positions = dataField - 4 * 4;
  for (let index = 0; index < 4; index += 1)
    bytes.writeInt32LE(0, positions + index * 4);
  const result = await inspect(bytes, { retained_name_bytes: 8 });
  expect(result.entries).toHaveLength(2);
  expect(result.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_resources.retained_name_bytes",
      effective_value: 8,
      required_value: 16,
      unit: "bytes",
    },
  });
  expect(result.coverage[0]?.status).toBe("unknown");
});

it("does not classify unchecked values as gaps after the name budget runs out", async () => {
  const bytes = Buffer.concat([
    dotnetResourcesFile({ a: resourceInt32(1), b: resourceInt32(2) }),
    Buffer.from("TAIL"),
  ]);
  const result = await inspect(bytes, { retained_name_bytes: 2 });
  expect(result.entries.map(({ path }) => path)).toEqual(["a"]);
  expect(result.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_resources.retained_name_bytes",
      effective_value: 2,
      required_value: 4,
    },
  });
  expect(result.coverage[0]?.status).toBe("unknown");
  expect(result.coverage[0]?.limitations).toHaveLength(1);
  expect(result.coverage[0]?.limitations.join(" ")).not.toContain(
    "outside every resource value",
  );
});

it("keeps each entry's data range when a neighbor's name does not decode", async () => {
  const bytes = dotnetResourcesFile({
    a: resourceSerialized("Contoso.Point", Buffer.of(9, 9)),
    b: resourceInt32(7),
  });
  const name = bytes.indexOf(Buffer.of(0x02, 0x62, 0x00));
  bytes[name + 1] = 0x00;
  bytes[name + 2] = 0xd8;
  const result = await inspect(bytes);
  expect(result.entries.map(({ path }) => path)).toEqual(["a"]);
  expect(result.entries[0]?.declaredSize).toBe(2);
  expect(result.contents.get("a")?.equals(Buffer.of(9, 9))).toBe(true);
  expect(result.coverage[0]).toMatchObject({
    status: "unknown",
    limitations: expect.arrayContaining([
      "1 resource name(s) are not well-formed UTF-16.",
    ]),
  });
});

it("auto-detects a magic-only resource set and reports its short header as truncated", async () => {
  const bytes = Buffer.from([0xce, 0xca, 0xef, 0xbe, 1, 0, 0, 0]);
  const path = await createTestTempFile(
    "rea-dotnet-resources-short-",
    "resources.bin",
    bytes,
  );
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { format: "dotnet-resources" },
  });
  const result = await inspect(bytes);
  expect(result.entries).toEqual([]);
  expect(result.failure).toMatchObject({
    reason: "truncated",
    parseFailure: { kind: "truncated", format: "dotnet-resources" },
  });
});

it.each([2, 3])(
  "auto-detects a resource set cut after %i magic bytes and reports it as truncated",
  async (length) => {
    const bytes = Buffer.from([0xce, 0xca, 0xef, 0xbe]).subarray(0, length);
    const path = await createTestTempFile(
      "rea-dotnet-resources-cut-magic-",
      "resources.bin",
      bytes,
    );
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { format: "dotnet-resources" },
    });
    const result = await inspect(bytes);
    expect(result.entries).toEqual([]);
    expect(result.failure).toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "dotnet-resources",
        detail: "magic extends past the end of the resource set",
        offset: 0,
        field: "magic",
        extent: { availableBytes: length, requiredBytes: 4 },
      },
    });
  },
);

it.each([
  ["a lone first magic byte", [0xce]],
  ["a longer file that leaves the magic", [0xce, 0xca, 0xef, 0x00, 1, 0, 0, 0]],
])("does not auto-detect %s as a resource set", async (_, values) => {
  const path = await createTestTempFile(
    "rea-dotnet-resources-near-magic-",
    "resources.bin",
    Buffer.from(values),
  );
  const target = await parseBinaryTarget(path);
  expect(target.ok && target.value.format === "dotnet-resources").toBe(false);
});
