import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  DEFAULT_AR_READER_LIMITS,
  type ArReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { AR_MAGIC } from "../domain/arFormat.js";
import { arMember } from "./ar.fixture.js";
import { ArArtifactReader } from "./ArArtifactReader.js";

const arFile = (...members: Buffer[]): Buffer =>
  Buffer.concat([AR_MAGIC, ...members]);

const inspect = async (bytes: Buffer, limits?: ArReaderLimits) => {
  const path = await createTestTempFile("rea-ar-", "archive.bin", bytes);
  const reader = closedAfterTest(new ArArtifactReader(path, undefined, limits));
  let failure: unknown;
  const { entries, coverage } = await collectEntriesWithCoverage(
    reader,
    (cause) => {
      failure = cause;
    },
  );
  const contents = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind === "file")
      contents.set(
        entry.path,
        (await buffer(await reader.open(entry))).toString(),
      );
    else
      await expect(reader.open(entry)).rejects.toThrow(
        "no physical byte range",
      );
  }
  return {
    entries,
    failure,
    coverage,
    contents,
    metadata: reader.formatMetadata(),
    path,
  };
};

it("reads GNU and BSD long names and aligns stored member ranges", async () => {
  const result = await inspect(
    arFile(
      arMember("/", "index"),
      arMember("//", "very-long-gnu-name.o/\n"),
      arMember("/0", "one"),
      arMember("#1/20", "very-long-bsd-name.otwo"),
      arMember("last.o/", "three"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["very-long-gnu-name.o", "one"],
    ["very-long-bsd-name.o", "two"],
    ["last.o", "three"],
  ]);
  expect(result.metadata).toEqual({
    kind: "ar",
    archive_kind: "regular",
    symbol_tables: 1,
  });
  expect(result.entries[0]?.formatMetadata).toMatchObject({
    mode: 0o100644,
    uid: 10,
    gid: 20,
    member_bytes: 3,
  });
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(await parseBinaryTarget(result.path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "ar" },
  });
});

it("reads inline names and headers that extend past a read window", async () => {
  const inlinePayload = "a".repeat(16_230);
  const result = await inspect(
    arFile(
      arMember("first.txt", "small"),
      arMember("#1/20", "long-asset-label.txt" + inlinePayload),
      arMember("inside.txt", "inside!"),
      arMember("next.txt", "next"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["first.txt", "small"],
    ["long-asset-label.txt", inlinePayload],
    ["inside.txt", "inside!"],
    ["next.txt", "next"],
  ]);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
});

it("reads Microsoft COFF long names from a NUL-terminated name table", async () => {
  const result = await inspect(
    arFile(
      arMember("/", "first-linker"),
      arMember("/", "second-linker"),
      arMember(
        "//",
        "api-ms-win-core-synch-l1-2-0.dll\0obj\\long-object-name.obj\0",
      ),
      arMember("/0", "one"),
      arMember("/33", "two"),
      arMember("aclui.dll/", "three"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["api-ms-win-core-synch-l1-2-0.dll", "one"],
    ["obj\\long-object-name.obj", "two"],
    ["aclui.dll", "three"],
  ]);
  expect(result.metadata).toMatchObject({ symbol_tables: 2 });
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
});

const hiddenTable = "H".repeat(4096);

it.each<{
  name: string;
  members: readonly Buffer[];
  contents: readonly (readonly [string, string])[];
  symbolTables: number;
  limitations: number;
}>([
  {
    name: "symbol and name tables after a member",
    members: [
      arMember("real.o/", "real"),
      arMember("/", hiddenTable),
      arMember("//", "hidden-name.o/\n"),
      arMember("last.o/", "last"),
    ],
    contents: [
      ["real.o", "real"],
      ["last.o", "last"],
    ],
    symbolTables: 0,
    limitations: 2,
  },
  {
    name: "a second name table after a member",
    members: [
      arMember("/", "index"),
      arMember("//", "long.o/\n"),
      arMember("/0", "one"),
      arMember("//", "other.o/\n"),
      arMember("/0", "two"),
    ],
    contents: [
      ["long.o", "one"],
      ["other.o", "two"],
    ],
    symbolTables: 1,
    limitations: 1,
  },
  {
    name: "a third linker member",
    members: [
      arMember("/", "first"),
      arMember("/", "second"),
      arMember("/", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 2,
    limitations: 1,
  },
  {
    name: "a late 64-bit index beside a member named like a BSD index",
    members: [
      arMember("real.o/", "real"),
      arMember("/SYM64/", hiddenTable),
      arMember("#1/9", "__.SYMDEFpayload"),
      arMember("last.o/", "last"),
    ],
    contents: [
      ["real.o", "real"],
      ["__.SYMDEF", "payload"],
      ["last.o", "last"],
    ],
    symbolTables: 0,
    limitations: 1,
  },
  {
    name: "a linker member after the name table",
    members: [
      arMember("//", "long.o/\n"),
      arMember("/", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 0,
    limitations: 1,
  },
  {
    name: "a second linker member after the name table",
    members: [
      arMember("/", "index"),
      arMember("//", "long.o/\n"),
      arMember("/", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 1,
    limitations: 1,
  },
  {
    name: "two linker members after the name table",
    members: [
      arMember("//", "long.o/\n"),
      arMember("/", "first"),
      arMember("/", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 0,
    limitations: 1,
  },
  {
    name: "a repeated BSD index as a member",
    members: [
      arMember("#1/9", "__.SYMDEFindex"),
      arMember("#1/9", "__.SYMDEFpayload"),
      arMember("real.o/", "real"),
    ],
    contents: [
      ["__.SYMDEF", "payload"],
      ["real.o", "real"],
    ],
    symbolTables: 1,
    limitations: 0,
  },
  {
    name: "consecutive name tables",
    members: [
      arMember("//", "long.o/\n"),
      arMember("//", "other.o/\n"),
      arMember("/0", "one"),
    ],
    contents: [["other.o", "one"]],
    symbolTables: 0,
    limitations: 1,
  },
  {
    name: "a name table after the EC symbols",
    members: [
      arMember("/", "first"),
      arMember("/", "second"),
      arMember("/<ECSYMBOLS>/", "ec-index"),
      arMember("//", "long.o/\n"),
      arMember("/0", "one"),
    ],
    contents: [["long.o", "one"]],
    symbolTables: 3,
    limitations: 1,
  },
  {
    name: "a BSD member named like a linker member",
    members: [
      arMember("/", "index"),
      arMember("#1/1", "/data"),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 1,
    limitations: 1,
  },
  {
    name: "a 64-bit index after a 32-bit one",
    members: [
      arMember("/", "index"),
      arMember("/SYM64/", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 1,
    limitations: 1,
  },
  {
    name: "a name table after an inline-named BSD index",
    members: [
      arMember("#1/9", "__.SYMDEFindex"),
      arMember("//", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 1,
    limitations: 1,
  },
  {
    name: "a name table after a BSD index",
    members: [
      arMember("__.SYMDEF", "index"),
      arMember("//", hiddenTable),
      arMember("real.o/", "real"),
    ],
    contents: [["real.o", "real"]],
    symbolTables: 1,
    limitations: 1,
  },
])("reads $name", async ({ members, contents, symbolTables, limitations }) => {
  const result = await inspect(arFile(...members));
  expect([...result.contents]).toEqual(contents);
  expect(result.metadata?.symbol_tables).toBe(symbolTables);
  expect(result.coverage).toEqual([
    {
      status: limitations === 0 ? "complete" : "unknown",
      limitations: Array.from({ length: limitations }, () =>
        expect.any(String),
      ),
    },
  ]);
});

it("names the tables it finds outside their leading positions", async () => {
  const { coverage } = await inspect(
    arFile(
      arMember("real.o/", "real"),
      arMember("/", hiddenTable),
      arMember("//", "hidden-name.o/\n"),
    ),
  );
  expect(coverage[0]?.limitations).toEqual([
    "1 ar member name(s) could not be decoded or represented as safe paths.",
    "1 ar name table(s) appear outside the leading table sequence; their bytes were available for name resolution but not inventoried as members.",
  ]);
});

const thinFile = (...members: readonly Buffer[]) =>
  Buffer.concat([Buffer.from("!<thin>\n"), ...members]);

it.each([
  ["a linker name after a member", ["real.o/", "/", "last.o/"]],
  ["a leading BSD index name", ["__.SYMDEF", "real.o/", "last.o/"]],
] as const)(
  "treats %s in a thin archive as an external member",
  async (_name, names) => {
    const result = await inspect(
      thinFile(...names.map((name) => arMember(name, "", 60))),
    );
    expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject(
      names.map((name) => ({
        source_path: name.length > 1 ? name.replace(/\/$/u, "") : name,
        external: true,
      })),
    );
    expect(result.metadata?.symbol_tables).toBe(0);
    expect(result.coverage[0]?.status).toBe("complete");
  },
);

it.each(["/", "/SYM64/"])(
  "treats a second linker member after %s in a thin archive as a stored index",
  async (first) => {
    const result = await inspect(
      thinFile(
        arMember(first, "index"),
        arMember("/", "", 60),
        arMember("middle.o/", "", 4),
        arMember("last.o/", "", 4),
      ),
    );
    expect(result.metadata?.symbol_tables).toBe(2);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContain(
      "1 second ar linker member(s) in a thin archive were treated as stored symbol tables; thin archives define one stored index, so following member offsets are uncertain.",
    );
  },
);

it("reads an llvm-lib import library whose name table ends with a newline pad", async () => {
  const result = await inspect(
    arFile(
      arMember("/", "first-linker"),
      arMember("/", "second-linker"),
      arMember("//", "tensorflow_framework.2.dll\0\n"),
      arMember("/0", "one"),
      arMember("/0", "two"),
    ),
  );
  expect(result.entries.map((entry) => entry.path)).toEqual([
    "tensorflow_framework.2.dll",
    "tensorflow_framework.2.dll",
  ]);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
});

it.each([
  { table: null, objectName: "first.obj" },
  { table: "long-object-name.obj\0", objectName: "long-object-name.obj" },
  {
    table: "tensorflow_framework.2.dll\0\n",
    objectName: "tensorflow_framework.2.dll",
  },
])(
  "reads COFF member $objectName after the EC symbol table",
  async ({ table, objectName }) => {
    const result = await inspect(
      arFile(
        arMember("/", "first-linker"),
        arMember("/", "second-linker"),
        ...(table === null ? [] : [arMember("//", table)]),
        arMember("/<ECSYMBOLS>/", "ec-symbols"),
        arMember(table === null ? "first.obj/" : "/0", "object"),
      ),
    );
    expect([...result.contents]).toEqual([[objectName, "object"]]);
    expect(result.metadata).toMatchObject({ symbol_tables: 3 });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  },
);

const coffLinkerMembers = [
  arMember("/", "first-linker"),
  arMember("/", "second-linker"),
] as const;
const coffNameTable = arMember("//", "long-object-name.obj\0");

it.each([false, true])(
  "retains an XFG map in the COFF index slot with a name table %s",
  async (longNames) => {
    const prefix = arFile(
      ...coffLinkerMembers,
      ...(longNames ? [coffNameTable] : []),
    );
    const result = await inspect(
      Buffer.concat([
        prefix,
        arMember("/<XFGHASHMAP>/", "map"),
        arMember(longNames ? "/0" : "a.obj/", "next"),
      ]),
    );
    expect([...result.contents]).toEqual([
      [longNames ? "long-object-name.obj" : "a.obj", "next"],
    ]);
    expect(result.metadata).toEqual({
      kind: "ar",
      archive_kind: "regular",
      symbol_tables: 2,
      coff_xfg_hash_map: { header_offset: prefix.length, member_bytes: 3 },
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  },
);

it.each([
  { label: "before linker members", prefix: [] },
  { label: "after one linker member", prefix: [coffLinkerMembers[0]] },
  {
    label: "after an ordinary member",
    prefix: [...coffLinkerMembers, arMember("a.obj/", "prior")],
  },
  {
    label: "after an EC index",
    prefix: [...coffLinkerMembers, arMember("/<ECSYMBOLS>/", "ec")],
  },
])(
  "keeps an XFG name $label outside the COFF index slot",
  async ({ prefix }) => {
    const result = await inspect(
      arFile(
        ...prefix,
        arMember("/<XFGHASHMAP>/", "map"),
        arMember("next.obj/", "next"),
      ),
    );
    expect(result.metadata).not.toHaveProperty("coff_xfg_hash_map");
    expect(result.coverage).toMatchObject([{ status: "unknown" }]);
    expect(result.contents.get("next.obj")).toBe("next");
  },
);

it("keeps the first XFG map and reports a repeated name", async () => {
  const prefix = arFile(...coffLinkerMembers);
  const result = await inspect(
    Buffer.concat([
      prefix,
      arMember("/<XFGHASHMAP>/", "map"),
      arMember("/<XFGHASHMAP>/", "repeat"),
      arMember("a.obj/", "next"),
    ]),
  );
  expect(result.metadata).toMatchObject({
    symbol_tables: 2,
    coff_xfg_hash_map: { header_offset: prefix.length, member_bytes: 3 },
  });
  expect(result.coverage).toMatchObject([{ status: "unknown" }]);
  expect([...result.contents]).toEqual([["a.obj", "next"]]);
});

it("does not report a truncated XFG map as complete metadata", async () => {
  const result = await inspect(
    arFile(...coffLinkerMembers, arMember("/<XFGHASHMAP>/", "map", 8)),
  );
  expect(result.metadata).not.toHaveProperty("coff_xfg_hash_map");
  expect(result.coverage).toMatchObject([{ status: "unknown" }]);
});

it("leaves a thin XFG name as an external reference", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      ...coffLinkerMembers,
      arMember("/<XFGHASHMAP>/", "", 8),
    ]),
  );
  expect(result.metadata).not.toHaveProperty("coff_xfg_hash_map");
  expect(result.entries.map(({ formatMetadata }) => formatMetadata)).toEqual([
    expect.objectContaining({ source_path: "/<XFGHASHMAP>/", external: true }),
  ]);
});

it.for([
  {
    label: "after /SYM64/ and a second linker member",
    preceding: [arMember("/SYM64/", "gnu-index"), coffLinkerMembers[1]],
    symbolIndex: true,
    unsafeNames: 0,
  },
  {
    label: "after a linker member and /SYM64/",
    preceding: [coffLinkerMembers[0], arMember("/SYM64/", "gnu-index")],
    symbolIndex: false,
    unsafeNames: 2,
  },
  {
    label: "after a name table and an ordinary COFF member",
    preceding: [...coffLinkerMembers, coffNameTable, arMember("/0", "prior")],
    symbolIndex: false,
    unsafeNames: 1,
  },
  {
    label: "when the name table precedes the two linker members",
    preceding: [coffNameTable, ...coffLinkerMembers],
    symbolIndex: false,
    unsafeNames: 3,
  },
])(
  "reads an EC index $label",
  async ({ preceding, symbolIndex, unsafeNames }) => {
    const result = await inspect(
      arFile(
        ...preceding,
        arMember("/<ECSYMBOLS>/", "ec-index"),
        arMember("next.obj/", "next"),
      ),
    );
    expect(result.entries.at(-1)?.path).toBe("next.obj");
    expect(result.coverage).toEqual([
      symbolIndex
        ? { status: "complete", limitations: [] }
        : {
            status: "unknown",
            limitations: [
              `${String(unsafeNames)} ar member name(s) could not be decoded or represented as safe paths.`,
            ],
          },
    ]);
  },
);

it("lists an EC index in a thin archive as an external member", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      ...coffLinkerMembers,
      arMember("/<ECSYMBOLS>/", "", 8),
    ]),
  );
  expect(result.metadata).toMatchObject({ symbol_tables: 2 });
  expect(result.entries.map(({ formatMetadata }) => formatMetadata)).toEqual([
    expect.objectContaining({ source_path: "/<ECSYMBOLS>/", external: true }),
  ]);
});

it("lists absolute member names under their last component", async () => {
  const result = await inspect(
    arFile(
      arMember("/", "first-linker"),
      arMember("/", "second-linker"),
      arMember(
        "//",
        "C:\\build\\Release\\decode.obj\0D:/out/reflect.obj\0C:\\build\\..\0/usr/lib/a\\b.o\0",
      ),
      arMember("/0", "one"),
      arMember("/28", "two"),
      arMember("/47", "unsafe"),
      arMember("/59", "three"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["decode.obj", "one"],
    ["reflect.obj", "two"],
    ["a\\b.o", "three"],
  ]);
  expect(
    result.entries.map(
      (entry) =>
        (entry.formatMetadata as { readonly source_path: string }).source_path,
    ),
  ).toEqual([
    "C:\\build\\Release\\decode.obj",
    "D:/out/reflect.obj",
    "/usr/lib/a\\b.o",
  ]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "3 ar member name(s) are absolute paths; each logical path keeps the last path component and each occurrence's source_path keeps the recorded name.",
        "1 ar member name(s) could not be decoded or represented as safe paths.",
      ],
    },
  ]);
});

it("preserves earlier entries when a later member is truncated", async () => {
  const result = await inspect(
    arFile(arMember("first.o/", "ok"), arMember("truncated.o/", "x", 30)),
  );
  expect([...result.contents]).toEqual([["first.o", "ok"]]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "Truncated ar member at byte 70: the header declares 30 byte(s) of member data, but only 2 byte(s) are available in the 132-byte file.",
      ],
    },
  ]);
});

it("reports a cut BSD name as truncated instead of over the name limit", async () => {
  const result = await inspect(
    arFile(arMember("first.o/", "ok"), arMember("#1/6", "x", 7)),
    { ...DEFAULT_AR_READER_LIMITS, name_bytes: 5 },
  );
  expect(result.failure).toBeUndefined();
  expect([...result.contents]).toEqual([["first.o", "ok"]]);
  expect(result.coverage).toMatchObject([
    {
      status: "unknown",
      limitations: [expect.stringContaining("Truncated ar member name")],
    },
  ]);
});

it("reports the declared and available bytes of a cut BSD member name", async () => {
  const result = await inspect(arFile(arMember("#1/6", "x", 7)));
  expect(result.failure).toBeUndefined();
  expect(result.entries).toEqual([]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "Truncated ar member name at byte 68: the header declares 6 byte(s) of inline name, but only 2 byte(s) are available in the 70-byte file.",
      ],
    },
  ]);
});

it("keeps thin external paths as declarations without opening their files", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      arMember("//", "../missing/long-object-name.o/\n"),
      arMember("/0", "", 11),
      arMember("/0", "", 19),
    ]),
  );
  expect(result.contents.size).toBe(0);
  expect(result.metadata?.archive_kind).toBe("thin");
  expect(result.coverage[0]?.status).toBe("complete");
  expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
    {
      external: true,
      source_path: "../missing/long-object-name.o",
      member_bytes: 11,
    },
    {
      external: true,
      source_path: "../missing/long-object-name.o",
      member_bytes: 19,
    },
  ]);
});

it("preserves Debian package recognition ahead of generic ar", async () => {
  const path = await createTestTempFile(
    "rea-ar-",
    "package.bin",
    arFile(arMember("debian-binary", "2.0\n")),
  );
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { format: "deb" },
  });
});

it("drops empty and dot folders inside long member names", async () => {
  const result = await inspect(
    arFile(
      arMember("//", "Debug//x.o/\nDebug/./y.o/\n"),
      arMember("/0", "x"),
      arMember("/12", "y"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["Debug/x.o", "x"],
    ["Debug/y.o", "y"],
  ]);
  expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
    { source_path: "Debug//x.o" },
    { source_path: "Debug/./y.o" },
  ]);
});

it("preserves filename spaces and treats interior NULs as unreadable", async () => {
  const result = await inspect(
    arFile(
      arMember(" leading.o/", "a"),
      arMember("space.o /", "b"),
      arMember("//", " long-name.o /\n"),
      arMember("/0", "c"),
      arMember("#1/10", "bsd.o \0\0\0\0d"),
      arMember("#1/3", "a\0be"),
    ),
  );
  expect([...result.contents]).toEqual([
    [" leading.o", "a"],
    ["space.o ", "b"],
    [" long-name.o ", "c"],
    ["bsd.o ", "d"],
  ]);
  expect(result.coverage[0]?.status).toBe("unknown");
});

it("does not classify a leading-space debian-binary as Debian", async () => {
  const result = await inspect(arFile(arMember(" debian-binary/", "2.0\n")));
  expect(await parseBinaryTarget(result.path)).toMatchObject({
    ok: true,
    value: { format: "ar" },
  });
});

it.each(["", "garbage"])(
  "keeps unknown executable permission for mode %s",
  async (mode) => {
    const bytes = arMember("file.o/", "data");
    bytes.write(mode.padEnd(8), 40, "ascii");
    const result = await inspect(arFile(bytes));
    expect(result.entries[0]).toMatchObject({
      executable: null,
      formatMetadata: { mode: null },
    });
  },
);

it.each([
  {
    field: "header_count",
    exact: 2,
    prefix: 1,
    parts: [arMember("one/", "a"), arMember("two/", "b")],
  },
  {
    field: "name_bytes",
    exact: 6,
    prefix: 1,
    parts: [arMember("one/", "a"), arMember("#1/6", "long.ob")],
  },
  {
    field: "name_bytes",
    exact: 6,
    prefix: 0,
    parts: [arMember("//", "long.o/\n"), arMember("/0", "b")],
  },
  {
    field: "name_table_bytes",
    exact: 8,
    prefix: 0,
    parts: [
      arMember("/", "index"),
      arMember("//", "long.o/\n"),
      arMember("/0", "b"),
    ],
  },
  {
    field: "retained_name_bytes",
    exact: 24,
    prefix: 1,
    parts: [
      arMember("//", "long.o/\n"),
      arMember("/0", "b"),
      arMember("/0", "c"),
    ],
  },
] as const)(
  "reports and recovers the exact $field admission",
  async ({ field, exact, prefix, parts }) => {
    const bytes = Buffer.concat([AR_MAGIC, ...parts]);
    for (const allowance of [exact, exact + 1]) {
      const result = await inspect(bytes, {
        ...DEFAULT_AR_READER_LIMITS,
        [field]: allowance,
      });
      expect(result.failure).toBeUndefined();
      expect(result.coverage[0]?.status).toBe("complete");
    }
    const refused = await inspect(bytes, {
      ...DEFAULT_AR_READER_LIMITS,
      [field]: exact - 1,
    });
    expect(refused.failure).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: `artifact_limits.ar.${field}`,
        effective_value: exact - 1,
        required_value: exact,
      },
    });
    expect(refused.entries).toHaveLength(prefix);
    expect(refused.coverage[0]?.status).toBe("unknown");
  },
);

it("preserves distinct nested thin-archive declarations without opening either archive", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      arMember("//", "missing-archive.a/\n"),
      arMember("/0:84", "", 123),
      arMember("/0:208", "", 456),
    ]),
  );
  expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
    {
      source_path: "missing-archive.a",
      nested_member_offset: 84,
      member_bytes: 123,
      external: true,
    },
    {
      source_path: "missing-archive.a",
      nested_member_offset: 208,
      member_bytes: 456,
      external: true,
    },
  ]);
  expect(result.contents.size).toBe(0);
  expect(result.coverage[0]?.status).toBe("complete");
});

it.each([false, true])(
  "keeps a table-referenced reserved filename as a member (thin=%s)",
  async (thin) => {
    const result = await inspect(
      Buffer.concat([
        thin ? Buffer.from("!<thin>\n") : AR_MAGIC,
        arMember("//", "__.SYMDEF/\n"),
        arMember("/0", thin ? "" : "data", 4),
        arMember("next.o/", thin ? "" : "next", 4),
      ]),
    );
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.formatMetadata).toMatchObject({
      source_path: "__.SYMDEF",
      external: thin,
    });
    expect(result.metadata?.symbol_tables).toBe(0);
    expect(result.coverage[0]?.status).toBe("complete");
  },
);

it("reports the complete GNU name length so one suggested increase recovers", async () => {
  const name = "long-name".repeat(20);
  const archive = arFile(arMember("//", `${name}/\n`), arMember("/0", "data"));
  const refused = await inspect(archive, {
    ...DEFAULT_AR_READER_LIMITS,
    name_bytes: 8,
  });
  expect(refused.failure).toMatchObject({
    readerLimit: { required_value: Buffer.byteLength(name) },
  });
  const admitted = await inspect(archive, {
    ...DEFAULT_AR_READER_LIMITS,
    name_bytes: Buffer.byteLength(name),
  });
  expect(admitted.failure).toBeUndefined();
  expect([...admitted.contents.keys()]).toEqual([name]);
});

it("retains malformed-name coverage and replaces cached table facts with each new table", async () => {
  const result = await inspect(
    arFile(
      arMember("//", "unterminated"),
      ...Array.from({ length: 512 }, () => arMember("/0", "")),
      arMember("//", "first-name.o/\n"),
      arMember("/0", "one"),
      arMember("//", "other-name.o/\n"),
      arMember("/0", "two"),
    ),
  );
  expect([...result.contents]).toEqual([
    ["first-name.o", "one"],
    ["other-name.o", "two"],
  ]);
  expect(result.coverage[0]?.status).toBe("unknown");
  expect(result.coverage[0]?.limitations).toContain(
    "512 ar member name(s) could not be decoded or represented as safe paths.",
  );
});

it("inventories GNU long names containing a newline and reads their payloads", async () => {
  const first = "a-long-file-name\nline-two.txt";
  const second = "another-long-file-name.txt";
  const secondOffset = Buffer.byteLength(first + "/\n");
  const result = await inspect(
    Buffer.concat([
      AR_MAGIC,
      arMember("//", `${first}/\n${second}/\n`),
      arMember("/0", "synthetic-content"),
      arMember(`/${String(secondOffset)}`, "control"),
    ]),
  );

  expect(result.failure).toBeUndefined();
  expect([...result.contents]).toEqual([
    [first, "synthetic-content"],
    [second, "control"],
  ]);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
});

it("reports a member header cut short after the magic as truncated", async () => {
  const result = await inspect(arFile(Buffer.from("cut.o/")));
  expect(result.entries).toEqual([]);
  expect(result.failure).toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "ar",
      offset: AR_MAGIC.length,
      field: "header",
      extent: { availableBytes: 6, requiredBytes: 60 },
    },
  });
});

it("retains readable members and inventory facts before a truncated ar header", async () => {
  const member = arMember("first.o/", "ok");
  const result = await inspect(arFile(member, Buffer.from("cut.o/")));
  const failure = {
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "ar",
      offset: AR_MAGIC.length + member.length,
      field: "header",
      extent: { availableBytes: 6, requiredBytes: 60 },
    },
  };
  expect([...result.contents]).toEqual([["first.o", "ok"]]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [expect.stringContaining("needs 60 bytes")],
    },
  ]);
  const metadata = { kind: "ar", archive_kind: "regular", symbol_tables: 0 };
  expect(result.metadata).toEqual(metadata);
  expect(result.failure).toMatchObject(failure);
  await expect(inventoryArtifact(result.path)).rejects.toMatchObject({
    ...failure,
    partialObservation: {
      normalized_result: {
        coverage: { scope: "container-entries", status: "unknown" },
        occurrences: expect.arrayContaining([
          expect.objectContaining({ format_metadata: metadata }),
          expect.objectContaining({ logical_path: "first.o" }),
        ]),
      },
    },
  });
});

it("keeps a complete final ar payload when only the alignment byte is missing", async () => {
  const archive = arFile(
    arMember("first.o/", "ok"),
    arMember("#1/6", "last.oabc"),
  );
  const unpadded = await inspect(archive.subarray(0, -1));
  expect([...unpadded.contents]).toEqual([
    ["first.o", "ok"],
    ["last.o", "abc"],
  ]);
  expect(unpadded.coverage).toMatchObject([
    {
      status: "unknown",
      limitations: [expect.stringContaining("padding byte")],
    },
  ]);
  const cut = await inspect(archive.subarray(0, -2));
  expect([...cut.contents]).toEqual([["first.o", "ok"]]);
  expect(cut.coverage).toMatchObject([
    {
      status: "unknown",
      limitations: [expect.stringContaining("Truncated ar member")],
    },
  ]);
});
it("retains both members and reports the first unexpected ar alignment byte", async () => {
  const first = arMember("first.o/", "x");
  const second = arMember("#1/6", "last.oabc");
  const archive = arFile(first, second);
  archive[69] = 0x41;
  archive[archive.length - 1] = 0xff;
  const result = await inspect(archive);
  expect([...result.contents]).toEqual([
    ["first.o", "x"],
    ["last.o", "abc"],
  ]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "Unexpected ar member padding at byte 69. The byte is outside the stored member.",
      ],
    },
  ]);
});

it("keeps zero-filled ar alignment complete and checks the next odd member", async () => {
  const archive = arFile(arMember("first.o/", "x"), arMember("last.o/", "y"));
  archive[69] = 0;
  expect((await inspect(archive)).coverage[0]?.status).toBe("complete");
  archive[archive.length - 1] = 0x41;
  expect((await inspect(archive)).coverage[0]).toMatchObject({
    status: "unknown",
    limitations: [expect.stringContaining("byte 131")],
  });
});
