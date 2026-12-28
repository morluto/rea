import { buffer } from "node:stream/consumers";

import { describe, expect, it, vi } from "vitest";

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
import { artifactFormatMetadataSchema } from "../domain/artifactFormatMetadata.js";
import {
  DEFAULT_QT_RESOURCE_READER_LIMITS,
  resolveArtifactReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { elf } from "../domain/binaryTarget.fixture.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import {
  ArtifactResourceScope,
  type ArtifactReaderTraversal,
} from "../resources/index.js";
import { inventoryArtifact } from "./inventory/ArtifactInventory.js";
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

  it.each([1, 2, 3] as const)(
    "retains signed modification times only when representable in version %i",
    async (version) => {
      const times = [-86_400_000n, -1n, 0n, -(2n ** 53n), 2n ** 53n];
      const bytes = buildRcc(
        times.map((modifiedMs, index) => ({
          path: `file-${String(index)}`,
          data: "abc",
          modifiedMs,
        })),
        { version },
      );
      const entries = await withReader(bytes, collectEntries);
      const expected =
        version === 1
          ? [null, null, null, null, null]
          : [-86_400_000, -1, 0, null, null];
      expect(
        entries.map((entry) =>
          artifactFormatMetadataSchema.parse(entry.formatMetadata),
        ),
      ).toMatchObject(
        expected.map((modified_ms) => ({ kind: "qt-rcc-entry", modified_ms })),
      );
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

  it("does not read a table as the content of a file", async () => {
    const bytes = buildRcc([{ path: "a", data: "x" }]);
    const aliases = [8, 16].map((field) => {
      const aliased = Buffer.from(bytes);
      aliased.copyWithin(12, field, field + 4);
      return aliased;
    });
    const beyond = Buffer.from(bytes);
    beyond.writeUInt32BE(0xffff, beyond.readUInt32BE(8) + 22 + 10);
    bytes.writeUInt32BE(5, 24);
    for (const image of [bytes, beyond, ...aliases])
      await withReader(image, async (reader) => {
        const [entry] = await collectEntries(reader);
        expect(entry!.declaredSize).toBeNull();
        await expect(reader.open(entry!)).rejects.toMatchObject({
          limitation: expect.stringContaining(
            "after the end of its data table",
          ),
        });
      });
  });

  it("does not read the header as a table", async () => {
    const image = buildRcc([{ path: "a", data: "x" }]);
    const data = Buffer.from(image);
    data.writeUInt32BE(4, 12);
    await withReader(data, async (reader) => {
      const [entry] = await collectEntries(reader);
      expect(entry!.declaredSize).toBeNull();
      await expect(reader.open(entry!)).rejects.toMatchObject({
        limitation: expect.stringContaining("data table"),
      });
    });
    for (const field of [8, 16]) {
      const table = Buffer.from(image);
      table.writeUInt32BE(4, field);
      expect(await refusal(table)).toMatchObject({
        message: expect.stringContaining("inside the header"),
      });
    }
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
        limitation: expect.stringContaining("after the end of its data table"),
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

  it.each(["zlib", "zstd"] as const)(
    "keeps the other files in the inventory when %s content is damaged",
    async (compression) => {
      const bytes = buildRcc([
        { path: "bad", data: "contents".repeat(9), compression },
        { path: "good", data: "fine" },
      ]);
      bytes.fill(0xff, 24 + 4 + 6, 24 + 4 + 9);
      const inventory = await inventoryArtifact(
        await createTestTempFile("rea-qt-", "app.rcc", bytes),
        { integrity: "fail", resourceScope: new ArtifactResourceScope() },
      );
      expect(inventory.coverage.status).toBe("unknown");
      expect(
        inventory.occurrences.map(
          ({ logical_path: path, hash_status: status }) => [path, status],
        ),
      ).toEqual([
        [".", "verified"],
        ["bad", "unavailable"],
        ["good", "verified"],
      ]);
      expect(inventory.occurrences[1]!.limitations).toEqual([
        expect.stringContaining("does not decompress"),
      ]);
    },
  );

  it("reports a failed read of compressed content as that failure", async () => {
    const path = await createTestTempFile(
      "rea-qt-",
      "app.rcc",
      buildRcc([{ path: "a", data: "contents", compression: "zlib" }]),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new QtResourceArtifactReader(path, admitted);
    try {
      const [entry] = await collectEntries(reader);
      const failure = Object.assign(new Error("read failed"), { code: "EIO" });
      vi.spyOn(admitted.handle, "read").mockRejectedValue(failure);
      await expect(
        reader.open(entry!).then((stream) => buffer(stream)),
      ).rejects.toBe(failure);
    } finally {
      vi.restoreAllMocks();
      await reader.close();
      await admitted.handle.close().catch(() => undefined);
    }
  });

  it("keeps files and directories with the same normalized name apart", async () => {
    const bytes = buildRcc([
      { path: "\u00e9", data: "file" },
      { path: "e\u0301/b", data: "inner" },
    ]);
    const inventory = await inventoryArtifact(
      await createTestTempFile("rea-qt-", "app.rcc", bytes),
      { integrity: "fail", resourceScope: new ArtifactResourceScope() },
    );
    expect(inventory.occurrences.map(({ logical_path: path }) => path)).toEqual(
      [".", "\u00e9", "\u00e9@2/b"],
    );
  });

  it("names many files with one path without searching again", async () => {
    const count = 30_000;
    const { read } = await inventory(
      buildRcc(Array.from({ length: count }, () => ({ path: "a", data: "" }))),
    );
    expect(Object.keys(read)).toHaveLength(count);
    expect(read).toHaveProperty([`a@${String(count)}`], "");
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

  it("counts the final path of each file", async () => {
    const image = buildRcc([
      { path: "a", data: "x", language: 0xffff, territory: 0xffff },
    ]);
    const bytes = "a@lang65535-territory65535/a".length;
    expect(
      await refusal(image, { ...LIMITS, path_bytes: bytes - 1 }),
    ).toMatchObject({
      readerLimit: { parameter: "artifact_limits.qt_rcc.path_bytes" },
    });
    expect(
      await refusal(image, { ...LIMITS, path_bytes: bytes }),
    ).toBeUndefined();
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

  it("counts the entries of all collections against one limit", async () => {
    const layout = { order: "tree-first", alignment: 1 } as const;
    const tables = buildQtTables(files);
    const source = bufferByteSource(
      embedQtTables(embedQtTables(carrier, tables, layout), tables, layout),
    );
    await expect(
      locateEmbeddedQtResources(source, { ...LIMITS, entry_count: 15 }),
    ).rejects.toMatchObject({
      readerLimit: {
        parameter: "artifact_limits.qt_rcc.entry_count",
        effective_value: 15,
      },
    });
    expect(
      await locateEmbeddedQtResources(source, { ...LIMITS, entry_count: 16 }),
    ).toHaveLength(2);
  });

  it("stops reading a tree at the directory allowance", async () => {
    const tables = buildQtTables(
      Array.from({ length: 10_000 }, (_, index) => ({
        path: `f${String(index)}`,
        data: "",
      })),
    );
    const source = bufferByteSource(
      embedQtTables(carrier, tables, { order: "tree-first", alignment: 1 }),
    );
    let largest = 0;
    await expect(
      locateEmbeddedQtResources(
        {
          size: source.size,
          readRange: (offset, length, destination) => {
            if (length !== source.size) largest = Math.max(largest, length);
            return source.readRange(offset, length, destination);
          },
        },
        { ...LIMITS, directory_bytes: 100_000 },
      ),
    ).rejects.toMatchObject({
      readerLimit: { parameter: "artifact_limits.qt_rcc.directory_bytes" },
    });
    expect(largest).toBeLessThanOrEqual(100_000);
  });

  it("keeps a valid collection when the other node width exceeds a limit", async () => {
    const tables = buildQtTables([
      { path: "a", data: "x", language: 82 },
      { path: "b", data: "y", language: 82 },
    ]);
    const source = bufferByteSource(
      embedQtTables(carrier, tables, { order: "tree-first", alignment: 1 }),
    );
    const bytes = tables.tree.length + tables.names.length;
    const [collection] = await locateEmbeddedQtResources(source, {
      ...LIMITS,
      directory_bytes: bytes,
    });
    expect(bytes).toBe(82);
    expect(collection!.names.size).toBe(2);
    await expect(
      locateEmbeddedQtResources(source, {
        ...LIMITS,
        directory_bytes: bytes - 1,
      }),
    ).rejects.toMatchObject({ reason: "limit" });
  });

  it.each(["zlib", "zstd"] as const)(
    "lists the names when %s data is cut inside its header",
    async (compression) => {
      const tables = buildQtTables([
        { path: "a", data: "contents", compression },
      ]);
      const image = embedQtTables(carrier, tables, {
        order: "tree-first",
        alignment: 1,
      });
      const data = image.indexOf(tables.data);
      for (const kept of [4, 6, 9]) {
        const [collection] = await locateEmbeddedQtResources(
          bufferByteSource(image.subarray(0, data + kept)),
          LIMITS,
        );
        expect(collection).toMatchObject({ dataOffset: null });
        expect(collection!.nodes).toHaveLength(2);
      }
    },
  );

  it.each([
    { version: 1, compression: "zlib" },
    { version: 1, compression: "none" },
    { version: 2, compression: "zlib" },
    { version: 3, compression: "zstd" },
    { version: 3, compression: "none" },
  ] as const)(
    "reads one $compression file of version $version before zero padding",
    async ({ version, compression }) => {
      const tables = buildQtTables(
        [{ path: "a", data: "hello", compression, language: 0 }],
        { version },
      );
      const image = embedQtTables(carrier, tables, {
        order: "data-first",
        alignment: 1,
      });
      expect(
        await inventory(Buffer.concat([image, Buffer.alloc(32)]), true),
      ).toMatchObject({ read: { a: "hello" } });
    },
  );

  it("reads packed tables at any offset", async () => {
    for (const padding of [0, 1, 2, 3])
      expect(
        await inventory(
          embedQtTables(
            Buffer.concat([carrier, Buffer.alloc(padding, 0xcc)]),
            buildQtTables(files),
            { order: "data-first", alignment: 1 },
          ),
          true,
        ),
      ).toMatchObject({ read: contents });
  });

  it("finds tables with long names", async () => {
    const name = "n".repeat(3000);
    for (const order of ["tree-first", "data-first"] as const)
      expect(
        await inventory(
          embedQtTables(carrier, buildQtTables([{ path: name, data: "x" }]), {
            order,
            alignment: 16,
          }),
          true,
        ),
      ).toMatchObject({ read: { [name]: "x" } });
  });

  it("inspects the program and names the setting when the search is stopped", async () => {
    const path = await createTestTempFile(
      "rea-qt-",
      "app",
      embedQtTables(carrier, buildQtTables(files), {
        order: "tree-first",
        alignment: 16,
      }),
    );
    const inventory = await inventoryArtifact(path, {
      integrity: "fail",
      resourceScope: new ArtifactResourceScope(),
      readerLimits: resolveArtifactReaderLimits({ qt_rcc: { entry_count: 1 } }),
    });
    expect(inventory.manifest.root_format).toBe("elf");
    expect(inventory.limitations).toContainEqual(
      expect.stringMatching(
        /Qt resource recognition remains unknown.*artifact_limits\.qt_rcc\.entry_count/u,
      ),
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
