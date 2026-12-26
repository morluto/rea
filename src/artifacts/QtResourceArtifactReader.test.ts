import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  artifactPreparationRecoveryCases,
  artifactReaderLifecycleCases,
  artifactSourcePreparationBoundaryCases,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import {
  buildQtTables,
  buildRcc,
  embedQtTables,
  type QtFixtureFile,
} from "../../tests/fixtures/qtResources.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_QT_RESOURCE_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { elf } from "../domain/binaryTarget.fixture.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import type { ArtifactReaderTraversal } from "../resources/index.js";
import { QtResourceArtifactReader } from "./QtResourceArtifactReader.js";
import { locateEmbeddedQtResources } from "./QtResourceLocation.js";

const LIMITS = DEFAULT_QT_RESOURCE_READER_LIMITS;

const files: readonly QtFixtureFile[] = [
  { path: "qml/Main.qml", data: "import QtQuick\nItem {}\n" },
  { path: "qml/Big.qml", data: "x".repeat(100_000), compression: "zlib" },
  { path: "qml/images/logo.svg", data: "<svg/>", compression: "zstd" },
  { path: "qml/ü.txt", data: "" },
  { path: "qml/Main.qml", data: "de", language: 42, territory: 82 },
];

const contents = {
  "qml/Main.qml": "import QtQuick\nItem {}\n",
  "qml/Big.qml": "x".repeat(100_000),
  "qml/images/logo.svg": "<svg/>",
  "qml/ü.txt": "",
  "qml/Main.qml@lang42-territory82": "de",
};

const withReader = async <T>(
  bytes: Buffer,
  use: (reader: QtResourceArtifactReader) => Promise<T>,
  { limits = LIMITS, embedded = false } = {},
): Promise<T> => {
  const path = await createTestTempFile("rea-qt-", "app", bytes);
  const source = embedded
    ? await openRegularFile(path, { symlinks: "reject" })
    : undefined;
  const reader = new QtResourceArtifactReader(
    path,
    source && {
      kind: "qt-rcc",
      source,
      collections: await locateEmbeddedQtResources(
        bufferByteSource(bytes),
        limits,
      ),
    },
    limits,
  );
  try {
    return await use(reader);
  } finally {
    await reader.close();
    await source?.handle.close().catch(() => undefined);
  }
};

const inventory = (bytes: Buffer, embedded = false) =>
  withReader(
    bytes,
    async (reader) => {
      let coverage: ArtifactReaderTraversal | undefined;
      const read: Record<string, string> = {};
      for await (const entry of reader.entries(undefined, {
        onCoverage: (observed) => {
          coverage = observed;
        },
      }))
        read[entry.path] = (await buffer(await reader.open(entry))).toString();
      return { read, coverage, metadata: reader.formatMetadata() };
    },
    { embedded },
  );

const refusal = (bytes: Buffer, limits = LIMITS) =>
  withReader(
    bytes,
    async (reader) => {
      for (const entry of await collectEntries(reader))
        await buffer(await reader.open(entry));
      return undefined;
    },
    { limits },
  ).catch((cause: unknown) => cause);

describe("Qt resource files", () => {
  it.each([1, 2, 3] as const)(
    "reads the directories, languages and compressed files of version %s",
    async (version) => {
      expect(await inventory(buildRcc(files, { version }))).toMatchObject({
        read: contents,
        coverage: { status: "complete", limitations: [] },
        metadata: {
          embedded: false,
          format_version: version,
          flags: version === 3 ? 0 : null,
          collections: [
            {
              node_bytes: version === 1 ? 14 : 22,
              file_count: 5,
              directory_count: 3,
            },
          ],
        },
      });
    },
  );

  it("reports where each file is stored, its compression and its time", async () => {
    const bytes = buildRcc(files);
    const entries = await withReader(bytes, collectEntries);
    expect(entries.find(({ path }) => path === "qml/Big.qml")).toMatchObject({
      sourcePath: ":/qml/Big.qml",
      declaredSize: 100_000,
      formatMetadata: {
        kind: "qt-rcc-entry",
        compression: "zlib",
        language: 1,
        territory: 0,
        modified_ms: 1_700_000_000_000,
      },
    });
    const plain = entries.find(({ path }) => path === "qml/Main.qml")!;
    expect(
      bytes
        .subarray(plain.byteOffset!, plain.byteOffset! + plain.byteLength!)
        .toString(),
    ).toBe(contents["qml/Main.qml"]);
  });

  it("numbers files that share a path and renames unsafe names", async () => {
    const { read } = await inventory(
      buildRcc([
        { path: "qmldir", data: "one" },
        { path: "qmldir", data: "two" },
        { path: "..", data: "three" },
      ]),
    );
    expect(read).toEqual({
      qmldir: "one",
      "qmldir@2": "two",
      "entry-3": "three",
    });
  });

  it("keeps the other files when one lies outside the file", async () => {
    const bytes = buildRcc([
      { path: "a", data: "first" },
      { path: "b", data: "second" },
    ]);
    bytes.writeUInt32BE(0xffff, 24 + 4 + "first".length);
    const { entries, coverage } = await withReader(bytes, async (reader) => {
      let observed: ArtifactReaderTraversal | undefined;
      const listed = [];
      for await (const entry of reader.entries(undefined, {
        onCoverage: (value) => {
          observed = value;
        },
      }))
        listed.push(entry);
      await expect(reader.open(listed[1]!)).rejects.toMatchObject({
        limitation: expect.stringContaining("after the end of the file"),
      });
      expect((await buffer(await reader.open(listed[0]!))).toString()).toBe(
        "first",
      );
      return { entries: listed, coverage: observed };
    });
    expect(entries.map(({ declaredSize }) => declaredSize)).toEqual([5, null]);
    expect(coverage).toMatchObject({
      status: "unknown",
      limitations: [
        expect.stringMatching(/content of 1 listed file\(s\) is unknown/u),
        expect.stringMatching(/belong to no table and no file/u),
      ],
    });
  });

  it("reports names that Qt cannot look up", async () => {
    const { coverage, read } = await inventory(
      buildRcc([{ path: "a", data: "x" }], { badHash: true }),
    );
    expect(read).toEqual({ a: "x" });
    expect(coverage?.limitations).toEqual([
      expect.stringMatching(/1 stored name\(s\) do not match their hash/u),
    ]);
  });

  it("reports an empty resource file", async () => {
    expect(await inventory(buildRcc([]))).toMatchObject({
      read: {},
      coverage: { status: "complete" },
    });
  });

  it("names the damaged part", async () => {
    const image = buildRcc(files);
    const damaged = (change: (bytes: Buffer) => void): Buffer => {
      const bytes = Buffer.from(image);
      change(bytes);
      return bytes;
    };
    const kinds = await Promise.all(
      [
        image.subarray(0, 6),
        image.subarray(0, 22),
        image.subarray(0, -1),
        damaged((bytes) => bytes.writeUInt32BE(4, 4)),
        damaged((bytes) => bytes.writeUInt32BE(0xffffffff, 8)),
        damaged((bytes) => bytes.writeUInt16BE(8, bytes.readUInt32BE(8) + 4)),
        damaged((bytes) =>
          bytes.writeUInt32BE(0xffff, bytes.readUInt32BE(8) + 22),
        ),
      ].map(async (bytes) => {
        const failure = await refusal(bytes);
        return (failure as { parseFailure?: { kind: string } }).parseFailure
          ?.kind;
      }),
    );
    expect(kinds).toEqual([
      "truncated",
      "truncated",
      "truncated",
      "unsupported",
      "truncated",
      "malformed",
      "malformed",
    ]);
  });

  it.each(["zlib", "zstd"] as const)(
    "refuses %s content that does not match its declared size",
    async (compression) => {
      const stored = { path: "a", data: "contents".repeat(9), compression };
      const image = buildRcc([stored]);
      const corrupt = Buffer.from(image);
      corrupt.fill(0xff, 24 + 4 + 6, 24 + 4 + 9);
      const short = Buffer.from(image);
      if (compression === "zlib") short.writeUInt32BE(71, 24 + 4);
      else short.writeUInt8(short.readUInt8(24 + 4 + 5) - 1, 24 + 4 + 5);
      const long = Buffer.from(image);
      if (compression === "zlib") long.writeUInt32BE(73, 24 + 4);
      else long.writeUInt8(long.readUInt8(24 + 4 + 5) + 1, 24 + 4 + 5);
      for (const bytes of [corrupt, short, long]) {
        const failure = await refusal(bytes);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({
          message: expect.stringMatching(/does not decompress|ended early/u),
        });
      }
    },
  );

  it("names the setting that stopped it", async () => {
    const image = buildRcc(files);
    for (const [field, value] of [
      ["entry_count", 7],
      ["directory_bytes", 100],
      ["path_bytes", 20],
    ] as const)
      expect(await refusal(image, { ...LIMITS, [field]: value })).toMatchObject(
        { readerLimit: { parameter: `artifact_limits.qt_rcc.${field}` } },
      );
    expect(await refusal(image, { ...LIMITS, entry_count: 8 })).toBeUndefined();
  });
});

describe("Qt resources inside a program", () => {
  const carrier = elf(2, 1, 62);

  it.each([
    { order: "tree-first", alignment: 32, version: 3 },
    { order: "tree-first", alignment: 1, version: 2 },
    { order: "data-first", alignment: 16, version: 3 },
    { order: "data-first", alignment: 4, version: 1 },
  ] as const)(
    "finds $order tables aligned to $alignment, version $version",
    async ({ order, alignment, version }) => {
      const tables = buildQtTables(files, { version });
      const layout = { order, alignment };
      const once = embedQtTables(carrier, tables, layout);
      const second = buildQtTables([
        { path: "qml/Main.qml", data: "other" },
        { path: "z", data: "last" },
      ]);
      const { read, coverage, metadata } = await inventory(
        embedQtTables(once, second, layout),
        true,
      );
      expect(read).toEqual({
        ...contents,
        "qml/Main.qml@2": "other",
        z: "last",
      });
      expect(coverage).toEqual({ status: "complete", limitations: [] });
      expect(metadata).toMatchObject({
        embedded: true,
        format_version: null,
        collections: [{ file_count: 5 }, { file_count: 2, node_bytes: 22 }],
      });
    },
  );

  it.each([
    { order: "tree-first", alignment: 32 },
    { order: "tree-first", alignment: 1 },
    { order: "data-first", alignment: 16 },
  ] as const)(
    "reads a single uncompressed file from $order tables aligned to $alignment",
    async (layout) => {
      const data = "module Example\n".repeat(20);
      expect(
        await inventory(
          embedQtTables(
            carrier,
            buildQtTables([{ path: "qmldir", data }]),
            layout,
          ),
          true,
        ),
      ).toMatchObject({ read: { qmldir: data } });
    },
  );

  it("does not take a length inside the content for the start of the table", async () => {
    const data = Buffer.alloc(300, 0x41);
    data.writeUInt32BE(300 - 100 - 4, 100);
    const { read } = await inventory(
      embedQtTables(carrier, buildQtTables([{ path: "color.icc", data }]), {
        order: "data-first",
        alignment: 16,
      }),
      true,
    );
    expect(read).toEqual({ "color.icc": data.toString() });
  });

  it("lists several files without content when two starts fit all of them", async () => {
    const [first, second] = [300, 284].map((length) => {
      const data = Buffer.alloc(300, 0x41);
      data.writeUInt32BE(length, 12);
      return data;
    });
    const located = await locateEmbeddedQtResources(
      bufferByteSource(
        embedQtTables(
          carrier,
          buildQtTables([
            { path: "a", data: first! },
            { path: "b", data: second! },
          ]),
          { order: "data-first", alignment: 16 },
        ),
      ),
      LIMITS,
    );
    expect(located).toMatchObject([{ dataOffset: null }]);
  });

  it("does not use alignment as evidence when the tables are packed", async () => {
    const data = Buffer.alloc(300, 0x41);
    data.writeUInt32BE(300 - 8 - 4, 8);
    const located = await locateEmbeddedQtResources(
      bufferByteSource(
        embedQtTables(
          Buffer.alloc(1025, 0x42),
          buildQtTables([{ path: "color.icc", data }]),
          { order: "data-first", alignment: 1 },
        ),
      ),
      LIMITS,
    );
    expect(located).toMatchObject([{ dataOffset: null }]);
  });

  it("counts whole names against the directory limit", async () => {
    const source = bufferByteSource(
      embedQtTables(
        carrier,
        buildQtTables([{ path: "n".repeat(1000), data: "x" }]),
        { order: "tree-first", alignment: 1 },
      ),
    );
    const bytes = 2 * 22 + 6 + 2000;
    await expect(
      locateEmbeddedQtResources(source, {
        ...LIMITS,
        directory_bytes: bytes - 1,
      }),
    ).rejects.toMatchObject({
      readerLimit: { parameter: "artifact_limits.qt_rcc.directory_bytes" },
    });
    expect(
      await locateEmbeddedQtResources(source, {
        ...LIMITS,
        directory_bytes: bytes,
      }),
    ).toHaveLength(1);
  });

  it("lists files without content when two starts are equally likely", async () => {
    const data = Buffer.alloc(300, 0x41);
    data.writeUInt32BE(300 - 108 - 4, 108);
    const bytes = embedQtTables(
      carrier,
      buildQtTables([{ path: "color.icc", data }]),
      { order: "data-first", alignment: 16 },
    );
    await withReader(
      bytes,
      async (reader) => {
        const [entry] = await collectEntries(reader);
        expect(entry).toMatchObject({
          path: "color.icc",
          declaredSize: null,
          byteOffset: null,
        });
        await expect(reader.open(entry!)).rejects.toMatchObject({
          limitation: expect.stringContaining("could not be established"),
        });
      },
      { embedded: true },
    );
  });

  it("names the setting that stopped the search", async () => {
    const source = bufferByteSource(
      embedQtTables(carrier, buildQtTables(files), {
        order: "tree-first",
        alignment: 1,
      }),
    );
    for (const field of ["entry_count", "directory_bytes"] as const)
      await expect(
        locateEmbeddedQtResources(source, { ...LIMITS, [field]: 7 }),
      ).rejects.toMatchObject({
        readerLimit: { parameter: `artifact_limits.qt_rcc.${field}` },
      });
  });

  it("does not take impossible name offsets for a resource tree", async () => {
    const tables = buildQtTables(files);
    const tree = Buffer.from(tables.tree);
    tree.writeUInt32BE(0xf0000000, tree.length - 22);
    const bytes = embedQtTables(
      carrier,
      { ...tables, tree },
      { order: "tree-first", alignment: 1 },
    );
    expect(
      await locateEmbeddedQtResources(bufferByteSource(bytes), {
        ...LIMITS,
        directory_bytes: 4096,
      }),
    ).toEqual([]);
  });

  it("finds tables across scan boundaries and none in other data", async () => {
    const tables = buildQtTables(files);
    const padded = Buffer.concat([carrier, Buffer.alloc(1024 * 1024 - 80, 1)]);
    for (const extra of [0, 5, 13, 16]) {
      const located = await locateEmbeddedQtResources(
        bufferByteSource(
          embedQtTables(
            Buffer.concat([padded, Buffer.alloc(extra, 1)]),
            tables,
            { order: "tree-first", alignment: 1 },
          ),
        ),
        LIMITS,
      );
      expect(located).toHaveLength(1);
      expect(located[0]!.dataOffset).not.toBeNull();
    }
    const broken = embedQtTables(
      carrier,
      { ...tables, names: Buffer.from(tables.names).fill(0x41, 8, 10) },
      { order: "tree-first", alignment: 1 },
    );
    const zeros = Buffer.concat([carrier, Buffer.alloc(4096)]);
    zeros.set([2, 0, 0, 0, 40, 0, 0, 0, 1], carrier.length + 101);
    for (const bytes of [broken, zeros])
      expect(
        await locateEmbeddedQtResources(bufferByteSource(bytes), LIMITS),
      ).toEqual([]);
  });
});

const createReader = (
  ...[path, admitted]: ConstructorParameters<typeof QtResourceArtifactReader>
) => new QtResourceArtifactReader(path, admitted);
const single = () => buildRcc([{ path: "a", data: "x" }]);

artifactSourcePreparationBoundaryCases({
  label: "Qt resource",
  image: single,
  createReader,
});

artifactPreparationRecoveryCases({ image: single, createReader });

describe.each(["none", "zlib", "zstd"] as const)(
  "%s content",
  (compression) => {
    artifactReaderLifecycleCases({
      image: () =>
        buildRcc([
          { path: "a", data: "bytes", compression },
          { path: "b", data: "bytes", compression },
        ]),
      createReader,
    });
  },
);
