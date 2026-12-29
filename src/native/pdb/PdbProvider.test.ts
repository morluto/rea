import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  pe,
  type PeCodeViewFixture,
} from "../../domain/binaryTarget.fixture.js";
import {
  inspectPdbInputSchema,
  PDB_LIMITATIONS,
  PDB_NAME_TEXT_BUDGET,
  type Pdb,
} from "../../domain/native/pdb.js";
import {
  dbiStream,
  msfFile,
  PDB_FIXTURE_IDENTITY,
  PDB_FIXTURE_MODULES,
  pdbFile,
  pdbInfoStream,
  pdbStreams,
  type DbiFixtureOptions,
} from "./Pdb.fixture.js";
import { PdbProvider } from "./PdbProvider.js";

const inspect = async (
  pdb: Buffer,
  input: Record<string, unknown> = {},
  image?: Buffer,
) => {
  const root = await createTestTempDirectory("rea-pdb-");
  const path = join(root, "app.pdb");
  await writeFile(path, pdb);
  const pePath = join(root, "app.exe");
  if (image !== undefined) await writeFile(pePath, image);
  const provider = new PdbProvider();
  try {
    return await provider.inspect(
      inspectPdbInputSchema.parse({
        path,
        ...(image === undefined ? {} : { pe_path: pePath }),
        ...input,
      }),
    );
  } finally {
    await provider.close();
  }
};

const report = async (...args: Parameters<typeof inspect>): Promise<Pdb> => {
  const result = await inspect(...args);
  if (!result.ok) throw result.error;
  return result.value;
};

const refusal = async (...args: Parameters<typeof inspect>) => {
  const result = await inspect(...args);
  if (result.ok) throw new Error("Expected a refusal");
  return result.error;
};

const withDword = (offset: number, value: number): Buffer => {
  const bytes = pdbFile();
  bytes.writeUInt32LE(value, offset);
  return bytes;
};

const withDbi = (options: DbiFixtureOptions): Buffer =>
  pdbFile({ streams: pdbStreams(options) });

const withStream = (index: number, stream: Buffer | null): Buffer => {
  const streams: (Buffer | null)[] = pdbStreams();
  streams[index] = stream;
  return pdbFile({ streams });
};

describe("PDB identity and container", () => {
  it.each([512, 1024, 2048, 4096])(
    "reads scattered streams from a container of %s-byte blocks",
    async (blockSize) => {
      const modules = Array.from({ length: 200 }, (_, index) => ({
        name: `C:\\obj\\unit${String(index)}.obj`,
        objectFile: `C:\\lib\\part${String(index % 7)}.lib`,
      }));
      const value = await report(
        pdbFile({ blockSize, streams: pdbStreams({ modules }) }),
        { offset: 150, limit: 25 },
      );
      expect(value.container.block_size).toBe(blockSize);
      expect(value.identity).toEqual(PDB_FIXTURE_IDENTITY);
      expect(value.coverage.modules).toEqual({
        status: "complete",
        total: 200,
      });
      expect(
        value.modules.map(({ index, name, object_file }) => [
          index,
          name.text,
          object_file.text,
        ]),
      ).toEqual(
        modules
          .slice(150, 175)
          .map(({ name, objectFile }, index) => [
            150 + index,
            name,
            objectFile,
          ]),
      );
      expect(value.page).toMatchObject({ total: 200, next_offset: 175 });
    },
  );

  it("skips the free block maps that repeat through the container", async () => {
    const streams = [...pdbStreams(), Buffer.alloc(600 * 512, 7)];
    const value = await report(pdbFile({ streams }), {
      view: "streams",
      offset: 6,
    });
    expect(value.container.block_count).toBeGreaterThan(514);
    expect(value.streams).toEqual([
      { index: 6, bytes: 600 * 512, blocks: 600 },
    ]);
  });

  it("pages stream sizes and tells a deleted stream from an empty one", async () => {
    const value = await report(
      pdbFile({
        streams: [...pdbStreams(), null, Buffer.alloc(0)],
        trailingBytes: 512,
      }),
      { view: "streams", offset: 5, limit: 3 },
    );
    expect(value.streams).toEqual([
      { index: 5, bytes: 700, blocks: 2 },
      { index: 6, bytes: null, blocks: 0 },
      { index: 7, bytes: 0, blocks: 0 },
    ]);
    expect(value.page).toMatchObject({
      view: "streams",
      total: 8,
      next_offset: null,
    });
    expect(value.modules).toEqual([]);
    expect(value.coverage.modules.total).toBe(PDB_FIXTURE_MODULES.length);
    expect(value.container.trailing_bytes).toBe(512);
  });
});

describe("PDB modules and unread content", () => {
  it("reports DBI facts, module rows and where unread content is stored", async () => {
    const value = await report(withDbi({ age: 3, flags: 0x5 }));
    expect(value.dbi).toMatchObject({
      age: 3,
      toolchain_version: { major: 14, minor: 24 },
      machine: 0x8664,
      incrementally_linked: true,
      stripped: false,
      has_c_types: true,
      global_symbol_stream: null,
      symbol_record_stream: 5,
    });
    expect(value.modules).toEqual(
      PDB_FIXTURE_MODULES.map((module, index) => ({
        index,
        name: { text: module.name },
        object_file: { text: module.objectFile },
        symbol_stream: module.symbolStream ?? null,
        source_file_count: module.sourceFiles ?? 0,
      })),
    );
    expect(value.coverage.not_read).toEqual(
      expect.arrayContaining([
        { content: "public_symbols", stream: 5, stream_bytes: 700 },
        { content: "types", stream: 2, stream_bytes: 80 },
        { content: "ids", stream: 4, stream_bytes: 56 },
        { content: "module_symbols", stream: null, stream_bytes: null },
      ]),
    );
    expect(value.limitations).toEqual([PDB_LIMITATIONS.notRead]);
  });

  it("keeps the stored bytes of a name that is not UTF-8", async () => {
    const value = await report(
      withDbi({
        modules: [{ name: Buffer.from([0x63, 0xe9]), objectFile: "é.lib" }],
      }),
    );
    expect(value.modules).toMatchObject([
      {
        name: { text: null, bytes_hex: "63e9" },
        object_file: { text: "é.lib" },
      },
    ]);
  });

  it("counts the hex a name that is not UTF-8 is returned as against max_text_bytes", async () => {
    const stored = withDbi({
      modules: [{ name: Buffer.from([0x63, 0xe9]), objectFile: "é.lib" }],
    });
    const page = { offset: 0, limit: 1 };
    const required = 2 * 2 + Buffer.byteLength("é.lib");
    expect(
      await refusal(stored, { ...page, max_text_bytes: required - 1 }),
    ).toMatchObject({
      limit: { parameter: "max_text_bytes", required_value: required },
    });
    expect(
      (await report(stored, { ...page, max_text_bytes: required })).modules,
    ).toHaveLength(1);
  });

  it("counts the JSON escapes of control bytes in a valid UTF-8 name against max_text_bytes", async () => {
    const stored = withDbi({
      modules: [
        {
          name: Buffer.from([0x01, 0x01, 0x09, 0x0a, 0x61]),
          objectFile: "a.lib",
        },
      ],
    });
    const page = { offset: 0, limit: 1 };
    const required = 6 + 6 + 2 + 2 + 1 + Buffer.byteLength("a.lib");
    expect(
      await refusal(stored, { ...page, max_text_bytes: required - 1 }),
    ).toMatchObject({
      limit: { parameter: "max_text_bytes", required_value: required },
    });
    expect(
      (await report(stored, { ...page, max_text_bytes: required })).modules,
    ).toHaveLength(1);
  });

  it.each([
    ["short directory", pdbStreams().slice(0, 3)],
    ["empty stream", [...pdbStreams().slice(0, 3), Buffer.alloc(0)]],
    ["deleted stream", [...pdbStreams().slice(0, 3), null]],
  ])("reports absent DBI content for a %s", async (_name, streams) => {
    const value = await report(msfFile({ streams }));
    expect(value.dbi).toBeNull();
    expect(value.coverage.modules).toEqual({ status: "complete", total: 0 });
    expect(value.limitations).toContain(PDB_LIMITATIONS.noDbi);
  });

  it("names max_text_bytes with the bytes the selected page needs", async () => {
    const page = { offset: 0, limit: 1 };
    const escaped = "C:\\src\\main.obj".length + 2;
    const required = escaped * 2;
    expect(
      await refusal(pdbFile(), { ...page, max_text_bytes: required - 1 }),
    ).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: {
        parameter: "max_text_bytes",
        effective_value: required - 1,
        default_value: PDB_NAME_TEXT_BUDGET.default_value,
        required_value: required,
      },
    });
    expect(
      (await report(pdbFile(), { ...page, max_text_bytes: required })).modules,
    ).toHaveLength(1);
  });

  it("bounds the bytes it reads and not the file size", async () => {
    const streams = [...pdbStreams(), Buffer.alloc(200_000)];
    const small = await report(pdbFile({ streams }), { max_file_bytes: 8192 });
    expect(small.artifact.bytes).toBeGreaterThan(200_000);
    expect(
      await refusal(withDbi({ moduleBytes: Buffer.alloc(20_000) }), {
        max_file_bytes: 8192,
      }),
    ).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_file_bytes", effective_value: 8192 },
    });
  });
});

const REFUSED_FILES: readonly [string, Buffer, string, string][] = [
  ["foreign bytes", Buffer.alloc(64, 0x7f), "unrecognized", "magic"],
  ["an empty file", Buffer.alloc(0), "unrecognized", "magic"],
  [
    "MSF 2.00",
    Buffer.from(
      "Microsoft C/C++ program database 2.00\r\n\x1aJG\0\0",
      "latin1",
    ),
    "unsupported",
    "magic",
  ],
  ["a Portable PDB", Buffer.from("BSJB\x01\0\x01\0"), "unsupported", "magic"],
  ["a cut signature", pdbFile().subarray(0, 20), "truncated", "superblock"],
  ["a cut superblock", pdbFile().subarray(0, 40), "truncated", "superblock"],
  ["a cut file", pdbFile().subarray(0, 2048), "truncated", "NumBlocks"],
  ["a wrong block size", withDword(32, 768), "malformed", "BlockSize"],
  ["a large-page container", withDword(32, 8192), "unsupported", "BlockSize"],
  ["a misplaced free map", withDword(36, 3), "malformed", "FreeBlockMapBlock"],
  [
    "an unaligned directory",
    withDword(44, 41),
    "malformed",
    "NumDirectoryBytes",
  ],
  ["an empty directory", withDword(44, 0), "malformed", "NumDirectoryBytes"],
  [
    "a directory past its block map",
    withDword(44, 512 * 128 + 4),
    "malformed",
    "NumDirectoryBytes",
  ],
  [
    "a block map past the end",
    withDword(52, 9999),
    "malformed",
    "BlockMapAddr",
  ],
  ["a reserved block map", withDword(52, 0), "malformed", "BlockMapAddr"],
  [
    "spare directory bytes",
    pdbFile({ extraDirectoryBytes: 4 }),
    "malformed",
    "NumDirectoryBytes",
  ],
  [
    "a stream block past the end",
    pdbFile({ blockIndexes: [{ stream: 2, position: 0, block: 4000 }] }),
    "malformed",
    "stream[2]",
  ],
  [
    "a stream on a free block map",
    pdbFile({ blockIndexes: [{ stream: 2, position: 0, block: 2 }] }),
    "malformed",
    "stream[2]",
  ],
  [
    "two streams sharing a block",
    pdbFile({ blockIndexes: [{ stream: 2, position: 0, block: 3 }] }),
    "malformed",
    "stream[2]",
  ],
  [
    "a stream larger than its block list",
    pdbFile({ streamSizes: { 5: 512 * 100 } }),
    "malformed",
    "stream[5]",
  ],
  [
    "a stream smaller than its block list",
    pdbFile({ streamSizes: { 5: 100 } }),
    "malformed",
    "NumDirectoryBytes",
  ],
  [
    "a short info stream",
    withStream(1, Buffer.alloc(27)),
    "malformed",
    "stream[1]",
  ],
  ["a missing info stream", withStream(1, null), "malformed", "stream[1]"],
  [
    "an info stream without a GUID",
    withStream(1, pdbInfoStream({ version: 19970604 })),
    "unsupported",
    "stream[1].Version",
  ],
  [
    "a short DBI stream",
    withStream(3, Buffer.alloc(63)),
    "malformed",
    "stream[3]",
  ],
  [
    "a wrong DBI signature",
    withDbi({ signature: 5 }),
    "malformed",
    "stream[3].VersionSignature",
  ],
  [
    "an old DBI layout",
    withDbi({ version: 19970606 }),
    "unsupported",
    "stream[3].VersionHeader",
  ],
  [
    "DBI substreams that do not fill the stream",
    withStream(3, Buffer.concat([dbiStream(), Buffer.alloc(4)])),
    "malformed",
    "stream[3]",
  ],
  [
    "a partial module header",
    withDbi({ moduleBytes: Buffer.alloc(32) }),
    "malformed",
    "module[0]",
  ],
  [
    "a symbol record stream outside the stream table",
    withDbi({ symbolRecordStream: 99 }),
    "malformed",
    "DBI.SymRecordStreamIndex",
  ],
  [
    "a module symbol stream outside the stream table",
    withDbi({
      modules: [{ name: "a.obj", objectFile: "a.lib", symbolStream: 99 }],
    }),
    "malformed",
    "module[0].ModuleSymStream",
  ],
  [
    "an unterminated module name",
    withDbi({
      moduleBytes: Buffer.concat([Buffer.alloc(64), Buffer.from("main")]),
    }),
    "malformed",
    "module[0].ModuleName",
  ],
  [
    "an unterminated object name",
    withDbi({
      moduleBytes: Buffer.concat([Buffer.alloc(64), Buffer.from("m\0ab")]),
    }),
    "malformed",
    "module[0].ObjFileName",
  ],
];

describe("PDB refusals", () => {
  it.each(REFUSED_FILES)("refuses %s", async (_name, bytes, kind, field) => {
    const error = await refusal(bytes);
    expect(error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind, format: "pdb", field },
    });
    expect(error.partialObservation).toMatchObject({
      kind: "file-snapshot-hash",
      bytes: bytes.length,
    });
  });
});

describe("PDB module stream references", () => {
  const stored = withDbi({
    modules: [
      { name: "a.obj", objectFile: "a.lib", symbolStream: 99 },
      { name: "b.obj", objectFile: "b.lib" },
    ],
  });

  it.each([
    ["a page that skips the module", { offset: 1, limit: 1 }],
    ["no module rows", { limit: 0 }],
    ["the streams view", { view: "streams" }],
  ])("refuses a stream outside the table for %s", async (_name, page) => {
    expect(await refusal(stored, page)).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: {
        kind: "malformed",
        format: "pdb",
        field: "module[0].ModuleSymStream",
      },
    });
  });
});

describe("PDB and PE comparison", () => {
  const { guid } = PDB_FIXTURE_IDENTITY;
  const other = "01234567-89ab-cdef-0123-456789abcdef";
  const image = (codeView?: PeCodeViewFixture): Buffer =>
    pe(0x8664, 64, 0x0022, false, codeView);

  it.each([
    ["equal GUID and age", { guid, age: 1 }, "match", []],
    ["another GUID", { guid: other, age: 1 }, "mismatch", ["guid"]],
    ["another age", { guid, age: 2 }, "mismatch", ["age"]],
    [
      "another GUID and age",
      { guid: other, age: 2 },
      "mismatch",
      ["guid", "age"],
    ],
  ] as const)(
    "reports both sides for %s",
    async (_name, codeView, status, differences) => {
      const value = await report(pdbFile(), { limit: 0 }, image(codeView));
      expect(value.pe_match).toMatchObject({
        status,
        reason: null,
        differences,
        pdb: { guid, age: 1, dbi_age: 1 },
        pe: {
          machine: 0x8664,
          codeview: { ...codeView, pdb_path: { text: "app.pdb" } },
        },
      });
      expect(value.limitations.includes(PDB_LIMITATIONS.ageOnly)).toBe(
        differences.join() === "age",
      );
    },
  );

  it("reports a DBI age that agrees with the PE when the info age moved on", async () => {
    const value = await report(
      withStream(1, pdbInfoStream({ age: 4 })),
      {},
      image({ guid, age: 1 }),
    );
    expect(value.pe_match).toMatchObject({
      status: "mismatch",
      differences: ["age"],
      pdb: { age: 4, dbi_age: 1 },
      pe: { codeview: { age: 1 } },
    });
  });

  it.each([
    ["no CodeView record", image(), "codeview_absent", null],
    [
      "an NB10 record",
      image({ type: "NB10", age: 1 }),
      "codeview_without_guid",
      { guid: null, age: 1 },
    ],
    [
      "an undecodable record",
      image({ guid, pdbPath: "" }),
      "codeview_undecodable",
      null,
    ],
  ])("does not compare %s", async (_name, bytes, reason, codeview) => {
    const { pe_match: match } = await report(pdbFile(), {}, bytes);
    expect(match).toMatchObject({
      status: "not_comparable",
      reason,
      differences: [],
      pe: { artifact: { bytes: bytes.length } },
    });
    if (codeview === null) expect(match?.pe?.codeview).toBeNull();
    else expect(match?.pe?.codeview).toMatchObject(codeview);
  });

  it("keeps the PDB report when the selected PE is another format", async () => {
    const error = await refusal(pdbFile(), {}, Buffer.from("\x7fELF"));
    expect(error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      path: expect.stringMatching(/app\.exe$/u),
      failure: { kind: "unrecognized" },
      partialObservation: {
        identity: PDB_FIXTURE_IDENTITY,
        pe_match: { status: "not_comparable", reason: "pe_not_read", pe: null },
      },
    });
  });
});

describe("deleted stream slots", () => {
  it("refuses a DBI reference to a deleted stream", async () => {
    const streams = [...pdbStreams({ symbolRecordStream: 6 }), null];
    expect(await refusal(pdbFile({ streams }))).toBeInstanceOf(Error);
  });
});
