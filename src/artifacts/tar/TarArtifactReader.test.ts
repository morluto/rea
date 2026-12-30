import { createHash } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { buffer } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { waitFor } from "../../../tests/support/testWait.js";

import { observedFileInventoryEvidence } from "../../../tests/fixtures/artifactComparisonInventory.js";
import { compareArtifacts } from "../../domain/artifactComparison.js";
import { artifactInventoryResultSchema } from "../../domain/artifactGraph.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanArtifactInventory,
} from "../../../tests/fixtures/artifactInventory.js";
import {
  hasTruncatedTarHeader,
  recognizeTarPrefix,
} from "../../domain/tarFormat.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
} from "../../resources/index.js";
import { TarArtifactReader } from "./TarArtifactReader.js";
import { walkTar } from "./TarWalk.js";
import { DEFAULT_TAR_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import {
  GzipTarStream,
  PlainTarStream,
  TarStreamEnded,
} from "./TarByteStream.js";
import {
  gzipTarFixture,
  paxRecords,
  RELEASE_TAR_MEMBERS,
  tarFixture,
  tarHeader,
  tarMembers,
  withGzipComment,
  withGzipExtraField,
  writeTarChecksum,
  type TarFixtureMember,
} from "../../../tests/fixtures/tar.js";

const gnuLongNameMember = (path: string): TarFixtureMember => ({
  name: "././@LongLink",
  type: "L",
  data: `${path}\u0000`,
  dialect: "gnu",
});

const gnuVolumeLabel = (edit?: (block: Buffer) => void): Buffer => {
  const block = Buffer.alloc(512);
  block.write("Backup 1", 0, "latin1");
  block.write("15313546734", 136, "latin1");
  block.write("V", 156, "latin1");
  edit?.(block);
  return writeTarChecksum(block);
};

const labelled = (label: Buffer): Buffer =>
  Buffer.concat([
    label,
    tarFixture([{ name: "a.txt", data: "a", dialect: "gnu" }]),
  ]);

const write = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-tar-", name, bytes);

const read = async (bytes: Buffer, options: { expanded?: number } = {}) => {
  const reader = closedAfterTest(
    new TarArtifactReader(
      await write("archive.tar", bytes),
      undefined,
      options.expanded,
    ),
  );
  const coverage: ArtifactReaderTraversal[] = [];
  const omissions: ArtifactTraversalOmission[] = [];
  const entries: ArtifactEntry[] = [];
  const contents = new Map<string, string>();
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => coverage.push(value),
    onOmission: (value) => omissions.push(value),
  }))
    entries.push(entry);
  for (const entry of entries)
    if (entry.kind === "file")
      contents.set(
        entry.path,
        (await buffer(await reader.open(entry))).toString("utf8"),
      );
  return {
    entries,
    coverage,
    omissions,
    contents,
    metadata: reader.formatMetadata(),
  };
};

it("reads adjacent stored headers in bounded groups and skips a large payload", async () => {
  const data = Buffer.alloc(1024 * 1024, 1);
  const files = [
    { name: "payload", data },
    ...Array.from({ length: 260 }, (_, i) => ({ name: `empty-${String(i)}` })),
  ];
  const carrier = tarFixture(files);
  const handle = await open(await write("headers.tar", carrier), "r");
  const read = vi.spyOn(handle, "read");
  const stream = new PlainTarStream(handle, carrier.length);
  try {
    const result = await walkTar(stream, undefined, DEFAULT_TAR_READER_LIMITS);
    expect(result.endState).toBe("end-marker");
    expect(result.members.map((entry) => entry.path)).toEqual(
      files.map((file) => file.name),
    );
    expect(read.mock.calls.length).toBeLessThan(files.length / 8);
    const bytes = read.mock.settledResults.reduce(
      (count, result) =>
        count + (result.type === "fulfilled" ? result.value.bytesRead : 0),
      0,
    );
    expect(bytes).toBe(carrier.length - data.length);
  } finally {
    stream.close();
    await handle.close();
  }
});

it("honors cancellation when the next stored header is buffered", async () => {
  const carrier = tarFixture([{ name: "a" }, { name: "b" }, { name: "c" }]);
  const handle = await open(await write("buffered.tar", carrier), "r");
  const stream = new PlainTarStream(handle, carrier.length);
  try {
    await stream.read(512);
    await stream.read(512);
    await expect(stream.read(512, AbortSignal.abort())).rejects.toMatchObject({
      reason: "cancelled",
    });
    expect(stream.position).toBe(1024);
    expect(await stream.read(512)).toEqual(carrier.subarray(1024, 1536));
  } finally {
    stream.close();
    await handle.close();
  }
});

describe("tar recognition", () => {
  it("claims ustar, GNU and gzip-wrapped tar but not plain gzip", () => {
    expect(recognizeTarPrefix(tarFixture(RELEASE_TAR_MEMBERS))).toEqual({
      state: "recognized",
      compression: "none",
    });
    expect(
      recognizeTarPrefix(tarFixture([{ name: "a", dialect: "gnu" }])),
    ).toEqual({ state: "recognized", compression: "none" });
    expect(recognizeTarPrefix(gzipTarFixture(RELEASE_TAR_MEMBERS))).toEqual({
      state: "recognized",
      compression: "gzip",
    });
    expect(recognizeTarPrefix(gzipSync(Buffer.alloc(2048, 7)))).toBeUndefined();
  });

  it("claims an archive that starts with a GNU volume label", () => {
    const bytes = labelled(gnuVolumeLabel());
    expect(recognizeTarPrefix(bytes)).toEqual({
      state: "recognized",
      compression: "none",
    });
    expect(recognizeTarPrefix(gzipSync(bytes))).toEqual({
      state: "recognized",
      compression: "gzip",
    });
  });

  it.each([
    [
      "another typeflag",
      gnuVolumeLabel((block) => void block.write("0", 156, "latin1")),
    ],
    [
      "bytes in the magic field",
      gnuVolumeLabel((block) => void block.write("x", 257, "latin1")),
    ],
    [
      "bytes at the end of the block",
      gnuVolumeLabel((block) => void block.write("x", 511, "latin1")),
    ],
    ["a bad checksum", Buffer.from(gnuVolumeLabel()).fill("X", 0, 1)],
    ["a missing last byte", gnuVolumeLabel().subarray(0, 511)],
  ])("does not claim a label block with %s", (_name, block) => {
    expect(recognizeTarPrefix(block)).toBeUndefined();
  });

  it("reports the reason for a bad header checksum", () => {
    const bytes = tarFixture([{ name: "a.txt", data: "a" }]);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    expect(recognizeTarPrefix(bytes)).toEqual({
      state: "refused",
      reason: "tar first header checksum does not match",
    });
  });

  it.each([
    { dialect: "ustar", magicEnd: 263 },
    { dialect: "gnu", magicEnd: 265 },
  ] as const)(
    "distinguishes a short $dialect file from a bounded prefix",
    ({ dialect, magicEnd }) => {
      const archive = tarFixture([{ name: "a.txt", data: "a", dialect }]);
      expect(
        hasTruncatedTarHeader(archive.subarray(0, magicEnd - 1), magicEnd - 1),
      ).toBe(false);
      for (const length of [magicEnd, magicEnd + 1, 320]) {
        const bytes = archive.subarray(0, length);
        expect(hasTruncatedTarHeader(bytes, length)).toBe(true);
        expect(hasTruncatedTarHeader(bytes, archive.length)).toBe(false);
      }
    },
  );
});

describe.each([
  ["stored", tarFixture, "none"],
  ["gzip", gzipTarFixture, "gzip"],
] as const)("%s tar inventory", (_name, build, compression) => {
  it.each([
    { place: "first", before: [], paths: ["a.txt"] },
    {
      place: "after another member",
      before: [{ name: "b.txt", data: "b" }],
      paths: ["b.txt", "a.txt"],
    },
  ])(
    "reads every member when a GNU volume label is $place",
    async ({ before, paths }) => {
      const bytes = Buffer.concat([
        tarMembers(before),
        labelled(gnuVolumeLabel()),
      ]);
      const result = await read(
        compression === "gzip" ? gzipSync(bytes) : bytes,
      );
      expect(result.entries.map(({ path }) => path)).toEqual(paths);
      expect(result.contents.get("a.txt")).toBe("a");
      expect(result.coverage).toMatchObject([
        { status: "complete", limitations: [] },
      ]);
      expect(result.metadata).toMatchObject({
        dialects: before.length === 0 ? ["gnu"] : ["gnu", "ustar"],
        end_state: "end-marker",
      });
    },
  );

  it("lists members with modes, links and complete coverage", async () => {
    const result = await read(build(RELEASE_TAR_MEMBERS));
    expect(
      result.entries.map(({ path, kind, executable, declaredSize }) => ({
        path,
        kind,
        executable,
        declaredSize,
      })),
    ).toEqual([
      {
        path: "app/",
        kind: "directory",
        executable: false,
        declaredSize: null,
      },
      {
        path: "app/run.x86_64",
        kind: "file",
        executable: true,
        declaredSize: 15,
      },
      {
        path: "app/data.pck",
        kind: "file",
        executable: false,
        declaredSize: 15,
      },
      {
        path: "app/latest",
        kind: "symlink",
        executable: false,
        declaredSize: null,
      },
    ]);
    expect(result.entries[3]?.formatMetadata).toMatchObject({
      kind: "tar-entry",
      typeflag: "2",
      mode: 0o777,
      link_name: "run.x86_64",
      uname: "builder",
    });
    expect(result.entries[1]?.sourcePath).toBe("./app/run.x86_64");
    expect(result.entries[1]?.limitations).toEqual([]);
    expect(result.contents.get("app/data.pck")).toBe("GDPC-not-really");
    expect(result.coverage).toEqual([
      {
        status: "complete",
        limitations: [
          expect.stringMatching(
            /^\d+ tar member name\(s\) have empty or "\." folder segments/u,
          ),
        ],
      },
    ]);
    expect(result.metadata).toMatchObject({
      kind: "tar",
      compression,
      dialects: ["ustar"],
      member_count: 4,
      end_state: "end-marker",
      trailing_nonzero_bytes: 0,
    });
    expect(result.entries[1]?.byteOffset).toBe(
      compression === "none" ? 3 * 512 : null,
    );
  });

  it("reads the names tar stores for src/., src//sub and .//src", async () => {
    const result = await read(
      build([
        { name: ".//", type: "5" },
        { name: "./.", type: "5" },
        { name: "src/./", type: "5" },
        { name: "src/./a.txt", data: "a" },
        { name: "src//sub/", type: "5" },
        { name: "src//sub//b.txt", data: "b" },
        { name: ".//src/c.txt", data: "c" },
        { name: "src/./pipe", type: "6" },
        { name: "src/d.txt", data: "d" },
      ]),
    );
    expect(
      result.entries.map(({ path, sourcePath, kind }) => [
        path,
        sourcePath,
        kind,
      ]),
    ).toEqual([
      ["src/", "src/./", "directory"],
      ["src/a.txt", "src/./a.txt", "file"],
      ["src/sub/", "src//sub/", "directory"],
      ["src/sub/b.txt", "src//sub//b.txt", "file"],
      ["src/c.txt", ".//src/c.txt", "file"],
      ["src/d.txt", undefined, "file"],
    ]);
    expect([...result.contents]).toEqual([
      ["src/a.txt", "a"],
      ["src/sub/b.txt", "b"],
      ["src/c.txt", "c"],
      ["src/d.txt", "d"],
    ]);
    expect(result.omissions).toMatchObject([{ path: "src/pipe" }]);
    expect(result.coverage[0]?.limitations).toContainEqual(
      expect.stringMatching(/^5 tar member name/u),
    );
  });

  it("applies pax paths, GNU long names and the ustar prefix", async () => {
    const long = `${"d/".repeat(80)}leaf.bin`;
    const members: TarFixtureMember[] = [
      { name: "ignored", data: "pax", pax: { path: "pax/ünïcode.txt" } },
      { name: "short", data: "prefixed", prefix: "deep/prefix" },
      gnuLongNameMember(long),
      { name: long.slice(0, 99), data: "gnu-long", dialect: "gnu" },
    ];
    const result = await read(build(members));
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "pax/ünïcode.txt",
      "deep/prefix/short",
      long,
    ]);
    expect(result.contents.get(long)).toBe("gnu-long");
    expect(result.metadata).toMatchObject({
      pax_headers: 1,
      dialects: ["gnu", "ustar"],
    });
  });

  it("reads zero-padded decimal pax lengths from OCaml tar and keeps later members", async () => {
    const data = "a".repeat(513);
    const result = await read(
      build([
        {
          name: "PaxHeader",
          type: "x",
          data: "00000024 path=café.txt\n00000018 size=513\n",
        },
        { name: "short", size: 0, data },
        { name: "after", data: "ok" },
      ]),
    );
    expect([...result.contents]).toEqual([
      ["café.txt", data],
      ["after", "ok"],
    ]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("applies a Solaris X header to just the following member and reads past its extended size", async () => {
    const path = `docs/${"part-".repeat(21)}café.txt`;
    const data = "a".repeat(513);
    const result = await read(
      build([
        {
          name: "XHeader",
          type: "X",
          data: paxRecords({ path, size: String(data.length) }),
        },
        { name: "short", size: 0, data },
        { name: "after", data: "ok" },
      ]),
    );
    expect([...result.contents]).toEqual([
      [path, data],
      ["after", "ok"],
    ]);
    expect(result.metadata).toMatchObject({
      pax_headers: 1,
      end_state: "end-marker",
    });
    expect(result.omissions).toEqual([]);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("applies local pax values without changing inherited metadata", async () => {
    const result = await read(
      build([
        {
          name: "GlobalHead",
          type: "g",
          data: paxRecords({ uname: "alice", gid: "42", mtime: "1234.5" }),
        },
        { name: "inherited" },
        { name: "cleared", pax: { uname: "", gid: "", mtime: "" } },
        {
          name: "overridden",
          pax: { uname: "bob", gid: "7", mtime: "5678.25" },
        },
        { name: "inherited-again" },
      ]),
    );
    expect(
      result.entries.map((entry) => [entry.path, entry.formatMetadata]),
    ).toEqual([
      [
        "inherited",
        expect.objectContaining({ uname: "alice", gid: 42, mtime: 1234 }),
      ],
      [
        "cleared",
        expect.objectContaining({
          uname: "builder",
          gid: 1000,
          mtime: 1700000000,
        }),
      ],
      [
        "overridden",
        expect.objectContaining({ uname: "bob", gid: 7, mtime: 5678 }),
      ],
      [
        "inherited-again",
        expect.objectContaining({ uname: "alice", gid: 42, mtime: 1234 }),
      ],
    ]);
  });

  it("keeps sparse omissions correct across local and global pax deletions", async () => {
    const global = (
      records: Readonly<Record<string, string>>,
    ): TarFixtureMember => ({
      name: "GlobalHead",
      type: "g",
      data: paxRecords(records),
    });
    const result = await read(
      build([
        global({ "GNU.sparse.map": "0,1", "GNU.sparse.size": "1" }),
        { name: "sparse" },
        { name: "partly-cleared", pax: { "GNU.sparse.map": "" } },
        {
          name: "locally-cleared",
          pax: { "GNU.sparse.map": "", "GNU.sparse.size": "" },
        },
        { name: "sparse-again" },
        global({ "GNU.sparse.map": "0,2" }),
        global({ "GNU.sparse.map": "", "GNU.sparse.size": "" }),
        { name: "globally-cleared" },
        { name: "local-sparse", pax: { "GNU.sparse.name": "sparse-file" } },
        global({ "SCHILY.realsize": "4097" }),
        { name: "vendor-cleared", pax: { "SCHILY.realsize": "" } },
        { name: "vendor-inherited" },
        global({ "SCHILY.realsize": "" }),
        { name: "ordinary" },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "locally-cleared",
      "globally-cleared",
      "vendor-cleared",
      "ordinary",
    ]);
    expect(result.omissions).toEqual([
      { path: "sparse", kind: "unsupported" },
      { path: "partly-cleared", kind: "unsupported" },
      { path: "sparse-again", kind: "unsupported" },
      { path: "sparse-file", kind: "unsupported" },
      { path: "vendor-inherited", kind: "unsupported" },
    ]);
    expect(result.coverage[0]?.status).toBe("complete");
  });

  it("omits vendor sparse payloads and reads the following file at its stored offset", async () => {
    const result = await read(
      build([
        { name: "holes", pax: { "SUN.holesdata": " 2 4" }, data: "abcd" },
        { name: "expanded", pax: { "SCHILY.realsize": "4097" }, data: "abcd" },
        { name: "tail", pax: { "SCHILY.ino": "7" }, data: "intact" },
      ]),
    );
    expect(result.omissions).toEqual([
      { path: "holes", kind: "unsupported" },
      { path: "expanded", kind: "unsupported" },
    ]);
    expect([...result.contents]).toEqual([["tail", "intact"]]);
  });

  it("names a sparse member by its recorded path, not its placeholder", async () => {
    const sparse = (name: string) => ({
      "GNU.sparse.major": "1",
      "GNU.sparse.minor": "0",
      "GNU.sparse.name": name,
      "GNU.sparse.realsize": "1048576",
    });
    const result = await read(
      build([
        {
          name: "disk/GNUSparseFile.377/image.raw",
          pax: sparse("./disk/image.raw"),
          data: "1\n524288\n4\ndata",
        },
        {
          name: "short",
          pax: {
            ...sparse("disk/long.raw"),
            path: "disk/GNUSparseFile.377/long.raw",
          },
        },
        { name: "disk/GNUSparseFile.377/plain", data: "a" },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "disk/GNUSparseFile.377/plain",
    ]);
    expect(result.omissions).toEqual([
      { path: "disk/image.raw", kind: "unsupported" },
      { path: "disk/long.raw", kind: "unsupported" },
    ]);
  });

  it("reads the folders of a GNU incremental backup", async () => {
    const list = (...names: string[]) => `${names.join("\0")}\0\0`;
    const gnu = { dialect: "gnu" as const };
    const result = await read(
      build([
        { ...gnu, name: "./", type: "D", data: list("Ya.txt", "Ddeep") },
        { ...gnu, name: "./deep/", type: "D", data: list("Nold", "Yb.txt") },
        { ...gnu, name: "./a.txt", data: "a" },
        { ...gnu, name: "./deep/b.txt", data: "b" },
      ]),
    );
    expect(
      result.entries.map(({ path, kind, declaredSize }) => [
        path,
        kind,
        declaredSize,
      ]),
    ).toEqual([
      ["deep/", "directory", null],
      ["a.txt", "file", 1],
      ["deep/b.txt", "file", 1],
    ]);
    expect(result.entries[0]?.formatMetadata).toMatchObject({ typeflag: "D" });
    expect(result.contents.get("deep/b.txt")).toBe("b");
    expect(result.omissions).toEqual([]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringMatching(/^2 GNU incremental folder list/u),
          expect.stringMatching(/^3 tar member name/u),
        ],
      },
    ]);
  });

  it("does not call a POSIX incremental backup complete", async () => {
    const result = await read(
      build([
        { name: "s/", type: "5", pax: { "GNU.dumpdir": "Nkept\0Ynew\0\0" } },
        { name: "s/new", data: "a" },
      ]),
    );
    expect(result.entries.map(({ path }) => path)).toEqual(["s/", "s/new"]);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringMatching(/^1 GNU incremental folder list/u)],
      },
    ]);
  });

  it("lists a POSIX incremental backup whose folder list holds a name that is not UTF-8", async () => {
    const dumpList = Buffer.from("28 GNU.dumpdir=Ycafé\0Dsub\0\0\n", "latin1");
    expect(dumpList).toHaveLength(28);
    const result = await read(
      build([
        { name: "PaxHeader", type: "x", data: dumpList },
        { name: "s/", type: "5" },
        { name: "s/sub/", type: "5" },
        { name: "s/sub/z.txt", data: "z" },
      ]),
    );
    expect(result.entries.map(({ path }) => path)).toEqual([
      "s/",
      "s/sub/",
      "s/sub/z.txt",
    ]);
    expect(result.contents.get("s/sub/z.txt")).toBe("z");
    expect(result.metadata).toMatchObject({ end_state: "end-marker" });
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringMatching(/^1 GNU incremental folder list/u)],
      },
    ]);
  });

  it.each([
    { type: "g", record: "24 GNU.volume.label=été\n" },
    { type: "x", record: "32 GNU.volume.filename=café.bin\n" },
  ])(
    "reads past a non-UTF-8 GNU volume record: $record",
    async ({ type, record }) => {
      const data = Buffer.from(record, "latin1");
      expect(data).toHaveLength(Number.parseInt(record, 10));
      const result = await read(
        build([
          { name: "PaxHeader", type, data },
          { name: "first.txt", data: "a" },
          { name: "second.txt", data: "b" },
        ]),
      );
      expect(result.entries.map(({ path }) => path)).toEqual([
        "first.txt",
        "second.txt",
      ]);
      expect(result.metadata).toMatchObject({ end_state: "end-marker" });
      expect(result.coverage).toEqual([
        { status: "complete", limitations: [] },
      ]);
    },
  );

  it("omits typeflag D as a vendor record outside GNU headers", async () => {
    const result = await read(
      build([
        { name: "folder/", type: "D", data: "record" },
        { name: "after.txt", data: "a" },
      ]),
    );
    expect(result.entries.map(({ path }) => path)).toEqual(["after.txt"]);
    expect(result.omissions).toMatchObject([
      { path: "folder", kind: "unsupported" },
    ]);
  });

  it("reports sparse data even when the recorded name resembles the archive root", async () => {
    const result = await read(
      build([
        { name: "./", type: "5" },
        {
          name: "GNUSparseFile.7/data",
          type: "\0",
          pax: { "GNU.sparse.name": "./" },
          data: "data",
        },
        { name: "after", data: "a" },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["after"]);
    expect(result.omissions).toEqual([{ path: "./", kind: "unsupported" }]);
  });

  it("keeps the stored name in charge of a sparse member's data", async () => {
    const result = await read(
      build([
        {
          name: "disk/GNUSparseFile.9/x",
          type: "\0",
          pax: { "GNU.sparse.name": "disk/x/" },
          data: "data",
        },
        {
          name: "PaxHeaders/caf",
          type: "x",
          data: Buffer.from("28 GNU.sparse.name=caf\xe9.raw\n", "latin1"),
        },
        { name: "disk/GNUSparseFile.9/caf" },
        {
          name: "disk/GNUSparseFile.9/utf8",
          pax: { "GNU.sparse.name": "caf\u00e9.raw" },
        },
        { name: "after", data: "a" },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["after"]);
    expect(result.omissions.map(({ path }) => path)).toEqual([
      "disk/x",
      "caf\xe9.raw",
      "caf\u00e9.raw",
    ]);
    expect(result.coverage[0]?.limitations).toEqual([
      "tar pax GNU.sparse.name is not UTF-8 without hdrcharset=BINARY; decoded as Latin-1; raw hex: 636166e92e726177.",
    ]);
    expect(result.coverage[0]?.status).toBe("complete");
  });

  it("reports devices, FIFOs and hard links as omissions, not members", async () => {
    const result = await read(
      build([
        { name: "a.txt", data: "a" },
        { name: "dev/null", type: "3" },
        { name: "pipe", type: "6" },
        { name: "b.txt", type: "1", linkname: "a.txt" },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.omissions).toEqual([
      { path: "dev/null", kind: "character-device" },
      { path: "pipe", kind: "fifo" },
      { path: "b.txt", kind: "unsupported" },
    ]);
  });

  it("keeps members before a corrupt header and reports the stop as malformed", async () => {
    const good = tarMembers([{ name: "a.txt", data: "a" }]);
    const bad = tarHeader({ name: "b.txt" }, 1);
    bad[0] = (bad[0] ?? 0) ^ 1;
    const result = await read(
      compression === "gzip"
        ? gzipSync(Buffer.concat([good, bad, Buffer.alloc(1536)]))
        : Buffer.concat([good, bad, Buffer.alloc(1536)]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: 1024,
    });
  });

  it.each([
    { name: "PaxHeader", type: "x", data: paxRecords({ path: "missing" }) },
    { name: "XHeader", type: "X", data: paxRecords({ path: "missing" }) },
    gnuLongNameMember("missing"),
    { name: "././@LongLink", type: "K", data: "missing\u0000" },
  ])(
    "reports a per-file extension ($type) without a following member",
    async (extension) => {
      const result = await read(
        build([{ name: "prior", data: "ok" }, extension]),
      );
      expect(result.contents.get("prior")).toBe("ok");
      expect(result.coverage[0]?.status).toBe("unknown");
      expect(result.metadata).toMatchObject({
        end_state: "malformed",
        end_offset: 2048,
      });
      expect(result.coverage[0]?.limitations.join(" ")).toContain(
        "no following member",
      );
    },
  );

  it.each([
    {
      type: "x",
      extension: (path: string): TarFixtureMember => ({
        name: "PaxHeader",
        type: "x",
        data: paxRecords({ path }),
      }),
    },
    {
      type: "X then x",
      extension: (path: string): TarFixtureMember => ({
        name: "XHeader",
        type: path === "first" ? "X" : "x",
        data: paxRecords({ path }),
      }),
    },
    { type: "L", extension: gnuLongNameMember },
    {
      type: "K",
      extension: (path: string): TarFixtureMember => ({
        name: "././@LongLink",
        type: "K",
        data: `${path}\u0000`,
        dialect: "gnu",
      }),
    },
  ])(
    "reports a per-file extension ($type) that repeats before its member",
    async ({ extension }) => {
      const result = await read(
        build([
          { name: "prior", data: "ok" },
          extension("first"),
          extension("second"),
          { name: "member", data: "body" },
        ]),
      );
      expect(result.entries.map((entry) => entry.path)).toEqual(["prior"]);
      expect(result.coverage[0]?.status).toBe("unknown");
      expect(result.metadata).toMatchObject({
        end_state: "malformed",
        end_offset: 2048,
      });
    },
  );

  it("reads a long link, a long name and a pax path that describe one member", async () => {
    const result = await read(
      build([
        {
          name: "././@LongLink",
          type: "K",
          data: "long-target\u0000",
          dialect: "gnu",
        },
        gnuLongNameMember("gnu-name"),
        {
          name: "PaxHeader",
          type: "x",
          data: paxRecords({ path: "pax-name" }),
        },
        { name: "link", type: "2", linkname: "ignored" },
        { name: "after", data: "ok" },
      ]),
    );
    expect(
      result.entries.map(({ path, linkTarget }) => ({
        path,
        target: linkTarget?.text ?? null,
      })),
    ).toEqual([
      { path: "pax-name", target: "long-target" },
      { path: "after", target: null },
    ]);
    expect(result.coverage[0]?.status).toBe("complete");
    expect(result.metadata).toMatchObject({ end_state: "end-marker" });
  });

  it("accepts a trailing global pax header", async () => {
    const result = await read(
      build([
        { name: "prior", data: "ok" },
        { name: "Global", type: "g", data: paxRecords({ uname: "builder" }) },
      ]),
    );
    expect(result.coverage[0]?.status).toBe("complete");
  });

  it.each([0, 256])(
    "reports an incomplete second end block (%i bytes)",
    async (bytes) => {
      const body = Buffer.concat([
        tarMembers([{ name: "a.txt", data: "a" }]),
        Buffer.alloc(512 + bytes),
      ]);
      const result = await read(compression === "gzip" ? gzipSync(body) : body);
      expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
      expect(result.metadata).toMatchObject({
        end_state: "truncated",
        end_offset: 1024,
      });
      expect(result.coverage[0]?.status).toBe("unknown");
    },
  );

  it.each([
    ["member", { name: "a", data: "x" }, 513],
    [
      "pax header",
      { name: "Global", type: "g", data: paxRecords({ uname: "builder" }) },
      1023,
    ],
  ] as const)(
    "locates nonzero %s padding in the tar stream and keeps the next file",
    async (_, first, offset) => {
      const body = tarFixture([first, { name: "next", data: "ok" }]);
      body[offset] = 0x41;
      body[2047] = 0xff;
      const result = await read(compression === "gzip" ? gzipSync(body) : body);
      expect(result.contents.get("next")).toBe("ok");
      if (first.name === "a") expect(result.contents.get("a")).toBe("x");
      expect(result.metadata).toMatchObject({
        end_state: "end-marker",
        end_offset: 2048,
        trailing_nonzero_bytes: 0,
      });
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `The first nonzero byte in block padding is at tar stream offset ${String(offset)}. It is outside the declared data.`,
          ],
        },
      ]);
    },
  );

  it("reports a non-zero second end block and counts the remaining data", async () => {
    const body = Buffer.concat([
      tarMembers([{ name: "a.txt", data: "a" }]),
      Buffer.alloc(512),
      Buffer.from("tail"),
      Buffer.alloc(509),
      Buffer.from("more"),
    ]);
    const result = await read(compression === "gzip" ? gzipSync(body) : body);
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: 1024,
      trailing_nonzero_bytes: 8,
    });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("reports non-zero bytes after the end marker as uninventoried", async () => {
    const body = Buffer.concat([
      tarMembers([{ name: "a.txt", data: "a" }]),
      Buffer.alloc(1024),
      Buffer.from("tail"),
    ]);
    const result = await read(compression === "gzip" ? gzipSync(body) : body);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "4 non-zero byte(s) follow the tar end-of-archive marker at offset 1024; they were not inventoried.",
        ],
      },
    ]);
  });
});

describe.each([
  ["stored", tarFixture],
  ["gzip", gzipTarFixture],
] as const)("%s tar header-only members", (_name, build) => {
  it("reads the next header after header-only members that declare a size", async () => {
    const result = await read(
      build([
        { name: "dir/", type: "5", mode: 0o755, size: 1024 },
        { name: "dir/hidden.sh", data: "hidden", mode: 0o755 },
        { name: "dir/latest", type: "2", linkname: "hidden.sh", size: 512 },
        { name: "dir/pipe", type: "6", size: 512 },
        { name: "dir/tty", type: "3", size: 512 },
        { name: "dir/a.txt", data: "a" },
      ]),
    );
    expect(result.entries.map(({ path, kind }) => ({ path, kind }))).toEqual([
      { path: "dir/", kind: "directory" },
      { path: "dir/hidden.sh", kind: "file" },
      { path: "dir/latest", kind: "symlink" },
      { path: "dir/a.txt", kind: "file" },
    ]);
    expect(result.contents).toEqual(
      new Map([
        ["dir/hidden.sh", "hidden"],
        ["dir/a.txt", "a"],
      ]),
    );
    expect(result.omissions).toEqual([
      { path: "dir/pipe", kind: "fifo" },
      { path: "dir/tty", kind: "character-device" },
    ]);
    expect(result.metadata).toMatchObject({
      member_count: 4,
      end_state: "end-marker",
    });
  });

  it("ignores pax and long-name sizes on header-only members", async () => {
    const longDir = `${"d/".repeat(60)}dir/`;
    const result = await read(
      build([
        {
          name: "latest",
          type: "2",
          linkname: "a.txt",
          pax: { size: "512" },
        },
        { name: "a.txt", data: "a" },
        gnuLongNameMember(longDir),
        { name: "truncated", type: "\u0000", dialect: "gnu", size: 512 },
        { name: "b.txt", data: "b" },
      ]),
    );
    expect(result.entries.map(({ path, kind }) => ({ path, kind }))).toEqual([
      { path: "latest", kind: "symlink" },
      { path: "a.txt", kind: "file" },
      { path: longDir, kind: "directory" },
      { path: "b.txt", kind: "file" },
    ]);
    expect(result.contents.get("b.txt")).toBe("b");
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });
});

describe("truncated tar", () => {
  it("drops a stored member whose data the file does not hold", async () => {
    const bytes = tarFixture([
      { name: "a.txt", data: "a" },
      { name: "big.bin", data: "x".repeat(2000) },
    ]).subarray(0, 512 * 4);
    const result = await read(bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata).toMatchObject({
      end_state: "truncated",
      end_offset: 1024,
    });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("reports a cut gzip stream as truncated and keeps the complete members", async () => {
    const whole = gzipTarFixture([
      { name: "a.txt", data: "a" },
      {
        name: "noise.bin",
        data: createHash("sha512").update("seed").digest("hex").repeat(400),
      },
    ]);
    const result = await read(whole.subarray(0, whole.length - 200));
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata?.end_state).toBe("truncated");
    expect(result.coverage[0]?.limitations[0]).toMatch(
      /^gzip stream ends before its end marker after \d+ decompressed byte\(s\); tar members after that point were not inventoried\.$/u,
    );
  });

  it("refuses a gzip stream that ends before the first tar block as the carrier's own failure", async () => {
    const ended = new TarStreamEnded(
      {
        kind: "truncated",
        format: "gzip",
        detail:
          "gzip stream ends before its end marker after 0 decompressed byte(s)",
      },
      undefined,
    );
    const stream = {
      position: 0,
      read: () => Promise.reject(ended),
      skip: () => Promise.reject(ended),
      trailingCarrierNonZero: () => Promise.reject(ended),
      close: () => undefined,
    };
    await expect(
      walkTar(stream, undefined, DEFAULT_TAR_READER_LIMITS),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "gzip" },
    });
  });

  it("refuses a file whose first header is invalid as malformed tar", async () => {
    const bytes = tarFixture([{ name: "a.txt", data: "a" }]);
    bytes[148] = 0x39;
    await expect(read(bytes)).rejects.toMatchObject({
      reason: "malformed",
      parseFailure: { kind: "malformed", format: "tar", offset: 0 },
    });
  });

  it.each([
    { dialect: "ustar", size: 263 },
    { dialect: "ustar", size: 264 },
    { dialect: "gnu", size: 265 },
    { dialect: "ustar", size: 320 },
  ] as const)(
    "reports a first $dialect header cut at $size bytes as truncated",
    async ({ dialect, size }) => {
      const bytes = tarFixture([
        { name: "a.txt", data: "a", dialect },
      ]).subarray(0, size);
      await expect(read(bytes)).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format: "tar",
          offset: 0,
          field: "header",
          extent: { availableBytes: size, requiredBytes: 512 },
        },
      });
    },
  );
});

describe("gzip expansion", () => {
  it.each([
    ["stored", tarFixture],
    ["gzip", gzipTarFixture],
  ] as const)(
    "counts the first refused %s chunk in the lower bound",
    async (_, archive) => {
      const bytes = archive([
        { name: "zeros.bin", data: Buffer.alloc(256 * 1024) },
      ]);
      const allowance = 64 * 1024;
      const failure = await read(bytes, { expanded: allowance }).catch(
        (cause: unknown) => cause,
      );
      expect(failure).toBeInstanceOf(ArtifactReaderFailure);
      if (!(failure instanceof ArtifactReaderFailure)) throw failure;
      expect(failure).toMatchObject({
        reason: "limit",
        boundary: "memory",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: allowance,
        },
      });
      expect(failure.readerLimit?.lower_bound).toBeGreaterThan(allowance);
      expect(failure.readerLimit?.lower_bound).toBeLessThan(256 * 1024);
      expect(failure.readerLimit).not.toHaveProperty("required_value");
    },
  );

  it("charges expansion as zlib produces it, so an idle reader cannot queue past the allowance", async () => {
    const path = await write(
      "zeros.tar.gz",
      gzipTarFixture([
        { name: "zeros.bin", data: Buffer.alloc(4 * 1024 * 1024) },
      ]),
    );
    const allowance = 64 * 1024;
    let charged = 0;
    let refused = false;
    const handle = await open(path, "r");
    const { size } = await handle.stat();
    const stream = new GzipTarStream(handle, size, (bytes) => {
      if (charged + bytes > allowance) {
        refused = true;
        throw new Error("allowance exhausted");
      }
      charged += bytes;
    });
    try {
      expect((await stream.read(1)).length).toBe(1);
      await waitFor(() => expect(refused).toBe(true));
      expect(charged).toBeLessThanOrEqual(allowance);
      await expect(stream.skip(size * 2000)).rejects.toThrow(
        "allowance exhausted",
      );
      expect(stream.position).toBeLessThanOrEqual(allowance);
    } finally {
      stream.close();
      await handle.close();
    }
  });

  it("preserves the decoded position across buffered reads, skips and EOF", async () => {
    const plain = Buffer.alloc(50_000, "0123456789abcdefg");
    const path = await write("stream.gz", gzipSync(plain));
    const handle = await open(path, "r");
    const { size } = await handle.stat();
    let charged = 0;
    const stream = new GzipTarStream(handle, size, (bytes) => {
      charged += bytes;
    });
    try {
      expect(await stream.read(511)).toEqual(plain.subarray(0, 511));
      const signal = AbortSignal.abort(new Error("caller cancelled"));
      await expect(stream.read(7, signal)).rejects.toMatchObject({
        reason: "cancelled",
      });
      await expect(stream.skip(7, signal)).rejects.toMatchObject({
        reason: "cancelled",
      });
      expect(stream.position).toBe(511);
      expect(await stream.skip(16_000)).toBe(16_000);
      expect(stream.position).toBe(16_511);
      expect(await stream.read(20_000)).toEqual(plain.subarray(16_511, 36_511));
      expect(await stream.skip(1_200)).toBe(1_200);
      expect(await stream.read(7)).toEqual(plain.subarray(37_711, 37_718));
      expect(await stream.skip(plain.length)).toBe(plain.length - 37_718);
      expect(stream.position).toBe(plain.length);
      expect(await stream.read(1)).toHaveLength(0);
      expect(charged).toBe(plain.length);
    } finally {
      stream.close();
      await handle.close();
    }
  });

  it("serves members opened out of archive order from a fresh decompression", async () => {
    const path = await write(
      "archive.tar.gz",
      gzipTarFixture([
        { name: "a.txt", data: "first" },
        { name: "b.txt", data: "second" },
      ]),
    );
    const reader = closedAfterTest(new TarArtifactReader(path));
    const entries: ArtifactEntry[] = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const second = await buffer(await reader.open(entries[1]!));
    const first = await buffer(await reader.open(entries[0]!));
    expect([first.toString(), second.toString()]).toEqual(["first", "second"]);
  });
});

describe("tar root inventory", () => {
  it("inventories a gzip tar root as a tar container with its members hashed", async () => {
    const path = await write(
      "release.tar.gz",
      gzipTarFixture(RELEASE_TAR_MEMBERS),
    );
    const graph = await inventoryArtifact(path);
    expect(graph.manifest.root_format).toBe("tar");
    expect(graph.coverage.status).toBe("complete");
    const data = graph.occurrences.find(
      (row) => row.logical_path === "app/data.pck",
    );
    expect(data).toMatchObject({
      hash_status: "verified",
      entry_kind: "file",
      format_metadata: { kind: "tar-entry", mode: 0o644 },
    });
  });

  it.each([
    [
      "an extra field",
      withGzipExtraField(gzipTarFixture(RELEASE_TAR_MEMBERS), 9000),
    ],
    [
      "a comment",
      withGzipComment(gzipTarFixture(RELEASE_TAR_MEMBERS), "C".repeat(14000)),
    ],
    [
      "an extra field and a comment",
      withGzipComment(
        withGzipExtraField(gzipTarFixture(RELEASE_TAR_MEMBERS), 9000),
        "C".repeat(3200),
      ),
    ],
  ])(
    "inventories a gzip tar root whose header carries %s",
    async (_name, bytes) => {
      const graph = await inventoryArtifact(await write("release", bytes));
      expect(graph.manifest.root_format).toBe("tar");
      expect(graph.coverage.status).toBe("complete");
      expect(
        graph.occurrences.find((row) => row.logical_path === ".")
          ?.format_metadata,
      ).toMatchObject({
        kind: "tar",
        compression: "gzip",
        end_state: "end-marker",
      });
      expect(
        graph.occurrences
          .filter(
            (row) => row.entry_kind === "file" && row.logical_path !== ".",
          )
          .map((row) => row.logical_path)
          .sort(),
      ).toEqual(["app/data.pck", "app/run.x86_64"]);
    },
  );
});

it("compares a stored symlink's destination apart from its permissions", async () => {
  const link = { name: "current", type: "2", linkname: "", mode: 0o777 };
  const evidence = async (member: TarFixtureMember) =>
    observedFileInventoryEvidence(
      artifactInventoryResultSchema.parse(
        await inventoryArtifact(await write("links.tar", tarFixture([member]))),
      ),
      "links.tar",
      "tar",
    );
  const left = await evidence(link);
  expect(compareArtifacts(left, await evidence(link)).changes).toEqual([]);
  for (const [change, dimension] of [
    [{ linkname: "target-b" }, "content"],
    [{ mode: 0o755 }, "metadata"],
  ] as const)
    expect(
      compareArtifacts(left, await evidence({ ...link, ...change })).changes,
    ).toContainEqual(
      expect.objectContaining({
        logical_path: "current",
        classification: "changed",
        dimensions: [dimension],
      }),
    );
});

describe("tar extraction", () => {
  it("materializes gzip tar members under a fresh output root", async () => {
    const path = await write(
      "release.tar.gz",
      gzipTarFixture(RELEASE_TAR_MEMBERS),
    );
    const snapshot = await scanArtifactInventory(path);
    const result = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "tar",
        outputRoot: join(dirname(path), "out"),
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(result.containment_verified).toBe(true);
    expect(
      await readFile(join(result.output_root, "app/data.pck"), "utf8"),
    ).toBe("GDPC-not-really");
  });
});

const end = Buffer.alloc(1024);

describe("tar header edge cases", () => {
  it("skips an old GNU sparse member's map extension blocks and keeps later members", async () => {
    const sparse = tarHeader(
      { name: "holes.bin", type: "S", dialect: "gnu" },
      512,
    );
    sparse[482] = 1;
    const extension = Buffer.alloc(512);
    extension[504] = 0;
    const result = await read(
      Buffer.concat([
        writeTarChecksum(sparse),
        extension,
        Buffer.alloc(512, 0x73),
        tarMembers([{ name: "after.txt", data: "after" }]),
        end,
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["after.txt"]);
    expect(result.omissions).toEqual([
      { path: "holes.bin", kind: "unsupported" },
    ]);
    expect(result.metadata?.end_state).toBe("end-marker");
  });

  it("decodes a non-UTF-8 name byte for byte as Latin-1", async () => {
    const header = tarHeader({ name: "x" }, 1);
    header[0] = 0x80;
    const result = await read(
      Buffer.concat([writeTarChecksum(header), Buffer.alloc(512, 0x61), end]),
    );
    expect(result.entries[0]?.path).toBe("\u0080");
    expect(result.entries[0]?.limitations).toEqual([
      "tar name is not UTF-8; decoded as Latin-1; raw hex: 80.",
    ]);
  });

  it("reads stored and gzip tar members following a binary extended attribute", async () => {
    const pax = Buffer.concat([
      Buffer.from("32 SCHILY.xattr.user.demo="),
      Buffer.from([0, 0xff, 0x0a, 0x3d, 0x80, 0x0a]),
      Buffer.from("12 path=abc\n"),
    ]);
    const archive = tarFixture([
      { name: "PaxHeader", type: "x", data: pax },
      { name: "header-name", data: "one" },
      { name: "next.txt", data: "two" },
    ]);
    for (const bytes of [archive, gzipSync(archive)]) {
      const result = await read(bytes);
      expect(result.coverage[0]?.status).toBe("complete");
      expect([...result.contents]).toEqual([
        ["abc", "one"],
        ["next.txt", "two"],
      ]);
    }
  });

  it("preserves GNU longlink and PAX binary linkpath target bytes", async () => {
    const long = "dir/".repeat(40) + "file";
    const pax = Buffer.from(
      "21 hdrcharset=BINARY\n16 linkpath=\xe9.x\n",
      "latin1",
    );
    const result = await read(
      tarFixture([
        { name: "LongLink", type: "K", dialect: "gnu", data: long + "\0" },
        { name: "gnu-link", type: "2", linkname: "ignored" },
        { name: "PaxHeader", type: "x", data: pax },
        { name: "pax-link", type: "2", linkname: "ignored" },
        { name: "utf8-link", type: "2", pax: { linkpath: "é.x" } },
      ]),
    );
    expect(
      result.entries.map(({ path, linkTarget }) => ({ path, linkTarget })),
    ).toEqual([
      {
        path: "gnu-link",
        linkTarget: { text: long, hex: Buffer.from(long).toString("hex") },
      },
      { path: "pax-link", linkTarget: { text: null, hex: "e92e78" } },
      { path: "utf8-link", linkTarget: { text: "é.x", hex: "c3a92e78" } },
    ]);
  });

  it("decodes a non-UTF-8 pax path as Latin-1 and keeps later members", async () => {
    const pax = Buffer.from(
      "21 hdrcharset=BINARY\n17 path=caf\xe9.txt\n",
      "latin1",
    );
    const strict = Buffer.from("17 path=caf\xe9.txt\n", "latin1");
    const archive = (records: Buffer) =>
      Buffer.concat([
        tarHeader({ name: "PaxHeader", type: "x" }, records.length),
        records,
        Buffer.alloc(512 - records.length),
        tarMembers([
          { name: "ignored", data: "a" },
          { name: "after.txt", data: "b" },
        ]),
        end,
      ]);
    const result = await read(archive(pax));
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "café.txt",
      "after.txt",
    ]);
    expect(result.entries[0]?.limitations).toEqual([
      "tar pax path is not UTF-8 under hdrcharset=BINARY; decoded as Latin-1; raw hex: 636166e92e747874.",
    ]);
    expect(result.metadata?.end_state).toBe("end-marker");
    expect(result.coverage[0]?.status).toBe("complete");
    const gnu = await read(archive(strict));
    expect(gnu.entries.map((entry) => entry.path)).toEqual([
      "café.txt",
      "after.txt",
    ]);
    expect(gnu.entries[0]?.limitations).toEqual([
      "tar pax path is not UTF-8 without hdrcharset=BINARY; decoded as Latin-1; raw hex: 636166e92e747874.",
    ]);
    expect(gnu.metadata?.end_state).toBe("end-marker");
  });

  it("stops reading a gzip member name once the stream is closed", async () => {
    const carrier = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0xff]),
      Buffer.alloc(1024 * 1024, 0x61),
    ]);
    const handle = closedAfterTest(
      await open(await write("endless-name.tar.gz", carrier), "r"),
    );
    const original = handle.read.bind(handle) as (
      target: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => Promise<{ bytesRead: number; buffer: Buffer }>;
    let stream: GzipTarStream | undefined;
    let reads = 0;
    handle.read = ((
      target: Buffer,
      offset: number,
      length: number,
      at: number,
    ) => {
      reads += 1;
      if (at >= 10) stream?.close();
      return original(target, offset, length, at);
    }) as typeof handle.read;
    stream = new GzipTarStream(handle, carrier.length, () => undefined);
    for (let turn = 0; turn < 64; turn += 1) await setImmediate();
    expect(reads).toBeLessThanOrEqual(2);
    expect((await stream.read(1)).length).toBe(0);
  });

  it("does not retry a short gzip read after the stream closes", async () => {
    const firstRead = phaseGate();
    const carrier = gzipSync(Buffer.from("tar bytes"));
    const positions: number[] = [];
    const handle = {
      read: (async (
        buffer: Buffer,
        offset: number,
        length: number,
        at: number,
      ) => {
        positions.push(at);
        if (at === 0) await firstRead.hold();
        const bytesRead = Math.min(at === 0 ? 10 : length, carrier.length - at);
        carrier.copy(buffer, offset, at, at + bytesRead);
        return { bytesRead, buffer };
      }) as FileHandle["read"],
    };
    const stream = new GzipTarStream(handle, carrier.length, () => undefined);
    stream.close();
    firstRead.release();
    await setImmediate();
    expect(positions).toEqual([0]);
  });

  it.each([
    { label: "ordinary abort", suppress: false },
    { label: "suppressed abort propagation", suppress: true },
  ])("cancels a gzip output wait with $label", async ({ suppress }) => {
    const contents = Buffer.from("tar bytes");
    const carrier = gzipSync(contents);
    const carrierRead = phaseGate();
    const handle = {
      read: (async (
        buffer: Buffer,
        offset: number,
        length: number,
        at: number,
      ) => {
        await carrierRead.hold();
        const bytesRead = carrier.copy(buffer, offset, at, at + length);
        return { bytesRead, buffer };
      }) as FileHandle["read"],
    };
    const stream = new GzipTarStream(handle, carrier.length, () => undefined);
    const controller = new AbortController();
    if (suppress)
      controller.signal.addEventListener(
        "abort",
        (event) => event.stopImmediatePropagation(),
        { once: true },
      );
    const reason = new Error("caller cancelled");
    const pending = stream.read(1, controller.signal);
    try {
      await carrierRead.reached(pending, "gzip carrier read");
      controller.abort(reason);
      await expect(
        Promise.race([pending, setImmediate("still waiting")]),
      ).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      expect(stream.position).toBe(0);

      const resumed = stream.read(contents.length);
      carrierRead.release();
      expect((await resumed).equals(contents)).toBe(true);
    } finally {
      stream.close();
      carrierRead.release();
      await pending.catch(() => undefined);
    }
  });

  it("refuses repeated global pax headers at the retained metadata allowance", async () => {
    const metadataBytes = 64 * 1024;
    const value = "x".repeat(8_000);
    const pieces: Buffer[] = [];
    const perRecord = Buffer.byteLength("k000") + value.length + 64;
    const count = Math.floor(metadataBytes / perRecord) + 2;
    for (let index = 0; index < count; index += 1) {
      const key = `k${String(index).padStart(3, "0")}`;
      const body = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(body) + 1;
      while (String(length).length + Buffer.byteLength(body) !== length)
        length = String(length).length + Buffer.byteLength(body);
      const pax = Buffer.from(`${String(length)}${body}`);
      pieces.push(
        tarHeader({ name: "PaxHeader", type: "g" }, pax.length),
        pax,
        Buffer.alloc((512 - (pax.length % 512)) % 512),
      );
    }
    const reader = closedAfterTest(
      new TarArtifactReader(
        await write("global-pax-budget.tar", Buffer.concat(pieces)),
        undefined,
        undefined,
        { ...DEFAULT_TAR_READER_LIMITS, metadata_bytes: metadataBytes },
      ),
    );
    await expect(async () => {
      for await (const entry of reader.entries()) void entry;
    }).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      readerLimit: {
        parameter: "artifact_limits.tar.metadata_bytes",
        effective_value: metadataBytes,
        unit: "bytes",
        can_increase: true,
      },
    });
  });

  it("charges retained pax owner names across members", async () => {
    const owner = "a".repeat(8_000);
    const group = "b".repeat(8_000);
    const archive = Buffer.concat([
      ...[
        ["uname", owner],
        ["gname", group],
      ].map(([key, value], index) => {
        const pax = Buffer.from(`8012 ${key}=${value}\n`);
        return Buffer.concat([
          tarHeader({ name: "PaxHeader", type: "x" }, pax.length),
          pax,
          Buffer.alloc(512 - (pax.length % 512)),
          tarHeader({ name: `file-${String(index)}` }, 0),
        ]);
      }),
      end,
    ]);
    const reader = new TarArtifactReader(
      await write("pax-owner-budget.tar", archive),
      undefined,
      undefined,
      { ...DEFAULT_TAR_READER_LIMITS, metadata_bytes: 24 * 1024 },
    );
    try {
      await expect(async () => {
        for await (const entry of reader.entries()) void entry;
      }).rejects.toMatchObject({
        reason: "limit",
        readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
      });
    } finally {
      await reader.close();
    }
    const accepted = await read(archive);
    expect(accepted.entries[0]?.formatMetadata).toMatchObject({ uname: owner });
    expect(accepted.entries[1]?.formatMetadata).toMatchObject({ gname: group });
    expect(accepted.coverage[0]?.status).toBe("complete");
  });

  it("keeps inherited owner charges when a global name is replaced", async () => {
    const owner = "a".repeat(3_000);
    const replacement = "b".repeat(3_000);
    const globalOwner = (value: string) => {
      const pax = Buffer.from(`3012 uname=${value}\n`);
      return Buffer.concat([
        tarHeader({ name: "GlobalHead", type: "g" }, pax.length),
        pax,
        Buffer.alloc(512 - (pax.length % 512)),
      ]);
    };
    const inventory = async (fourthMember: boolean) => {
      const archive = Buffer.concat([
        globalOwner(owner),
        tarHeader({ name: "first" }, 0),
        tarHeader({ name: "second" }, 0),
        globalOwner(replacement),
        tarHeader({ name: "third" }, 0),
        ...(fourthMember ? [tarHeader({ name: "fourth" }, 0)] : []),
        end,
      ]);
      const reader = new TarArtifactReader(
        await write("pax-global-owner-budget.tar", archive),
        undefined,
        undefined,
        { ...DEFAULT_TAR_READER_LIMITS, metadata_bytes: 24 * 1024 },
      );
      try {
        const entries: ArtifactEntry[] = [];
        for await (const entry of reader.entries()) entries.push(entry);
        return entries;
      } finally {
        await reader.close();
      }
    };
    expect(
      (await inventory(false)).map(({ formatMetadata }) =>
        formatMetadata?.kind === "tar-entry" ? formatMetadata.uname : undefined,
      ),
    ).toEqual([owner, owner, replacement]);
    await expect(inventory(true)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
    });
  });

  it("charges hdrcharset=BINARY warnings to the retained metadata allowance", async () => {
    const metadataBytes = 64 * 1024;
    const pax = Buffer.concat([
      Buffer.from("21 hdrcharset=BINARY\n8012 uname="),
      Buffer.alloc(8_000, 0xe9),
      Buffer.from("\n"),
    ]);
    const header = Buffer.concat([
      tarHeader({ name: "PaxHeader", type: "g" }, pax.length),
      pax,
      Buffer.alloc((512 - (pax.length % 512)) % 512),
    ]);
    const count = Math.floor(metadataBytes / (2 * 8_000)) + 2;
    const reader = closedAfterTest(
      new TarArtifactReader(
        await write(
          "global-pax-binary-budget.tar",
          Buffer.concat(Array.from({ length: count }, () => header)),
        ),
        undefined,
        undefined,
        { ...DEFAULT_TAR_READER_LIMITS, metadata_bytes: metadataBytes },
      ),
    );
    await expect(async () => {
      for await (const entry of reader.entries()) void entry;
    }).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
    });
  });

  it("charges recorded names that shrink to short paths to the retained metadata allowance", async () => {
    const metadataBytes = 64 * 1024;
    const members = Array.from({ length: 10 }, (_, index) => [
      gnuLongNameMember(`a/${"./".repeat(5_000)}${String(index)}`),
      { name: "short", dialect: "gnu" as const },
    ]).flat();
    const reader = new TarArtifactReader(
      await write("redundant-segments-budget.tar", tarFixture(members)),
      undefined,
      undefined,
      { ...DEFAULT_TAR_READER_LIMITS, metadata_bytes: metadataBytes },
    );
    try {
      await expect(async () => {
        for await (const entry of reader.entries()) void entry;
      }).rejects.toMatchObject({
        reason: "limit",
        readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
      });
    } finally {
      await reader.close();
    }
  });

  it("refunds hdrcharset=BINARY warnings that no inventoried member keeps", async () => {
    const metadataBytes = 64 * 1024;
    const pax = Buffer.concat([
      Buffer.from("21 hdrcharset=BINARY\n8012 uname="),
      Buffer.alloc(8_000, 0xe9),
      Buffer.from("\n"),
    ]);
    const local = Buffer.concat([
      tarHeader({ name: "PaxHeader", type: "x" }, pax.length),
      pax,
      Buffer.alloc((512 - (pax.length % 512)) % 512),
    ]);
    const fifo = (index: number) =>
      tarHeader({ name: `fifo${String(index)}`, type: "6" }, 0);
    const count = Math.floor(metadataBytes / (2 * 8_000)) + 2;
    const limits = {
      ...DEFAULT_TAR_READER_LIMITS,
      metadata_bytes: metadataBytes,
    };
    const walk = async (name: string, pieces: Buffer[]) => {
      const reader = new TarArtifactReader(
        await write(name, Buffer.concat([...pieces, end])),
        undefined,
        undefined,
        limits,
      );
      const omissions: ArtifactTraversalOmission[] = [];
      const coverage: ArtifactReaderTraversal[] = [];
      try {
        for await (const entry of reader.entries(undefined, {
          onOmission: (value) => omissions.push(value),
          onCoverage: (value) => coverage.push(value),
        }))
          void entry;
        return { omissions, coverage, metadata: reader.formatMetadata() };
      } finally {
        await reader.close();
      }
    };
    const kept = await walk(
      "local-pax-binary-refund.tar",
      Array.from({ length: count }, (_, index) =>
        Buffer.concat([local, fifo(index)]),
      ),
    );
    expect(kept.omissions).toHaveLength(count);
    expect(kept.coverage[0]?.limitations).toEqual([]);
    const sparse = (data: Buffer) =>
      tarMembers([
        { name: "PaxHeader", type: "x", data },
        { name: "GNUSparseFile.9/file" },
      ]);
    const utf8 = sparse(
      paxRecords({ "GNU.sparse.name": "\u00e9".repeat(6000) }),
    );
    expect((await walk("utf8-names.tar", [utf8, utf8])).omissions).toHaveLength(
      2,
    );
    const binary = sparse(
      Buffer.concat([
        Buffer.from("6022 GNU.sparse.name="),
        Buffer.alloc(6000, 0xe9),
        Buffer.from("\n"),
      ]),
    );
    await expect(
      walk("omitted-names.tar", [binary, binary]),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
    });
    const prefix = "./".repeat(20_000);
    const prefixedSparse = sparse(paxRecords({ "GNU.sparse.name": prefix }));
    const prefixedMember = tarMembers([
      {
        name: "PaxHeader",
        type: "x",
        data: paxRecords({ path: `${prefix}kept` }),
      },
      { name: "kept" },
    ]);
    const single = await walk("one-prefixed-name.tar", [prefixedMember]);
    expect(single.coverage[0]?.status).toBe("complete");
    for (const pieces of [
      [prefixedSparse, prefixedSparse],
      [prefixedMember, prefixedSparse],
      [prefixedMember, prefixedMember],
    ])
      await expect(walk("prefixed-names.tar", pieces)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: { parameter: "artifact_limits.tar.metadata_bytes" },
      });
    const repeated = await walk("local-pax-binary-repeated.tar", [
      ...Array.from({ length: count }, () => local),
      fifo(0),
    ]);
    expect(repeated.omissions).toEqual([]);
    expect(repeated.coverage[0]?.status).toBe("unknown");
    expect(repeated.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: local.length,
    });
  });

  it("stops as malformed at a pax size that is not a number, keeping earlier members", async () => {
    const pax = Buffer.from("12 size=abc\n");
    const result = await read(
      Buffer.concat([
        tarMembers([{ name: "a.txt", data: "a" }]),
        tarHeader({ name: "PaxHeader", type: "x" }, pax.length),
        pax,
        Buffer.alloc(512 - pax.length),
        tarMembers([{ name: "b.txt", data: "b" }]),
        end,
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: 2048,
    });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("honors a local deletion of an invalid global pax number for one member", async () => {
    const available = tarMembers([
      { name: "ordinary.txt" },
      {
        name: "GlobalHead",
        type: "g",
        data: paxRecords({ uid: "bad", gid: "bad", mtime: "-12.75" }),
      },
      {
        name: "masked.txt",
        data: "payload",
        pax: { uid: "", gid: "1234" },
      },
    ]);
    const result = await read(
      Buffer.concat([available, tarMembers([{ name: "invalid.txt" }]), end]),
    );
    expect(result.entries.map(({ path }) => path)).toEqual([
      "ordinary.txt",
      "masked.txt",
    ]);
    expect(result.entries[1]?.formatMetadata).toMatchObject({
      uid: 1000,
      gid: 1234,
      mtime: -12,
    });
    expect(result.contents.get("masked.txt")).toBe("payload");
    expect(result.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: available.length,
    });
    expect(result.coverage[0]?.limitations).toContainEqual(
      expect.stringContaining("Tar pax record uid is not a valid number"),
    );
  });

  it("recognizes a gzip tar whose header carries a comment longer than the probe bound", async () => {
    const tar = tarFixture([{ name: "a.txt", data: "a" }]);
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(tar), 0);
    trailer.writeUInt32LE(tar.length, 4);
    const bytes = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 0x08, 0x10, 0, 0, 0, 0, 0, 3]),
      Buffer.alloc(3072, 0x63),
      Buffer.alloc(1),
      deflateRawSync(tar),
      trailer,
    ]);
    expect(recognizeTarPrefix(bytes.subarray(0, 8192))).toEqual({
      state: "recognized",
      compression: "gzip",
    });
    const result = await read(bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.coverage[0]?.status).toBe("complete");
  });

  it("keeps a pre-1970 GNU base-256 modification time", async () => {
    const header = tarHeader({ name: "old.txt", dialect: "gnu" }, 1);
    header.fill(0xff, 136, 148);
    const result = await read(
      Buffer.concat([writeTarChecksum(header), Buffer.alloc(512, 0x61), end]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["old.txt"]);
    expect(result.entries[0]?.formatMetadata).toMatchObject({ mtime: -1 });
  });

  it("does not apply a pending pax size to a GNU long-name header", async () => {
    const pax = Buffer.from("12 size=513\n");
    const long = `${"n".repeat(120)}\u0000`;
    const bytes = Buffer.concat([
      tarHeader({ name: "PaxHeader", type: "x" }, pax.length),
      pax,
      Buffer.alloc(512 - pax.length),
      tarHeader(
        { name: "././@LongLink", type: "L", dialect: "gnu" },
        long.length,
      ),
      Buffer.from(long),
      Buffer.alloc(512 - long.length),
      tarHeader({ name: "short", dialect: "gnu" }, 1),
      Buffer.alloc(1024, 0x62),
      end,
    ]);
    const result = await read(bytes);
    expect(
      result.entries.map((entry) => [entry.path, entry.declaredSize]),
    ).toEqual([["n".repeat(120), 513]]);
  });

  it("returns to header owner names when a global pax record clears them", async () => {
    const global = (body: string) => {
      const records = Buffer.from(body);
      return Buffer.concat([
        tarHeader({ name: "GlobalHead", type: "g" }, records.length),
        records,
        Buffer.alloc(512 - records.length),
      ]);
    };
    const result = await read(
      Buffer.concat([
        global("15 uname=alice\n"),
        tarMembers([{ name: "a.txt", data: "a" }]),
        global("9 uname=\n"),
        tarMembers([{ name: "b.txt", data: "b" }]),
        end,
      ]),
    );
    expect(
      result.entries.map((entry) => [
        entry.path,
        (entry.formatMetadata as { uname: string }).uname,
      ]),
    ).toEqual([
      ["a.txt", "alice"],
      ["b.txt", "builder"],
    ]);
  });

  it("treats a cut-off zero block as truncation, not an end marker", async () => {
    const result = await read(
      Buffer.concat([
        tarMembers([{ name: "a.txt", data: "a" }]),
        Buffer.alloc(1),
      ]),
    );
    expect(result.metadata).toMatchObject({ end_state: "truncated" });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("keeps earlier members when a later header declares an unsafe size", async () => {
    const big = tarHeader({ name: "huge.bin", dialect: "gnu" }, 0);
    big.fill(0, 124, 136);
    big[124] = 0x80;
    big.fill(0xff, 125, 136);
    const result = await read(
      Buffer.concat([
        tarMembers([{ name: "a.txt", data: "a" }]),
        writeTarChecksum(big),
        end,
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata).toMatchObject({
      end_state: "malformed",
      end_offset: 1024,
    });
  });

  it("recognizes a small gzip tar whose trailer is damaged and keeps its complete member", async () => {
    const bytes = gzipSync(
      Buffer.concat([
        tarMembers([{ name: "a.txt", data: "a" }]).subarray(0, 600),
      ]),
    );
    bytes[bytes.length - 8] = (bytes[bytes.length - 8] ?? 0) ^ 0xff;
    expect(recognizeTarPrefix(bytes)).toEqual({
      state: "recognized",
      compression: "gzip",
    });
    const result = await read(bytes);
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.contents.get("a.txt")).toBe("a");
    expect(result.metadata?.end_state).toBe("malformed");
  });

  it.each(["end-marker", "eof"] as const)(
    "reports non-zero bytes appended after zero-padded gzip as unknown coverage at %s",
    async (endState) => {
      const members = [{ name: "a.txt", data: "a" }];
      const gzip =
        endState === "end-marker"
          ? gzipTarFixture(members)
          : gzipSync(tarMembers(members));
      const result = await read(
        Buffer.concat([gzip, Buffer.alloc(16), Buffer.from("tail")]),
      );
      expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
      expect(result.contents.get("a.txt")).toBe("a");
      expect(result.metadata).toMatchObject({
        end_state: endState,
        end_offset: 1024,
        trailing_nonzero_bytes: 4,
      });
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            ...(endState === "eof"
              ? [
                  "Tar stream ended at offset 1024 without its end-of-archive marker; members after the last header may be missing.",
                ]
              : []),
            `4 non-zero byte(s) follow the gzip stream at file offset ${String(gzip.length)}; they were not inventoried.`,
          ],
        },
      ]);
    },
  );

  it.each(["one member", "two members"] as const)(
    "keeps every member when non-zero bytes directly follow a gzip tar of %s",
    async (carrier) => {
      const archive = tarFixture([
        { name: "a.txt", data: "a" },
        {
          name: "noise.bin",
          data: createHash("sha512").update("seed").digest("hex").repeat(400),
        },
        { name: "z.txt", data: "z" },
      ]);
      const gzip =
        carrier === "one member"
          ? gzipSync(archive)
          : Buffer.concat([
              gzipSync(archive.subarray(0, 1024)),
              gzipSync(archive.subarray(1024)),
            ]);
      const bytes = Buffer.concat([gzip, Buffer.from("TRAILING-GARBAGE")]);
      expect(recognizeTarPrefix(bytes)).toEqual({
        state: "recognized",
        compression: "gzip",
      });
      const result = await read(bytes);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "a.txt",
        "noise.bin",
        "z.txt",
      ]);
      expect(result.contents.get("z.txt")).toBe("z");
      expect(result.metadata).toMatchObject({
        end_state: "end-marker",
        trailing_nonzero_bytes: 16,
      });
      expect(result.coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            `16 non-zero byte(s) follow the gzip stream at file offset ${String(gzip.length)}; they were not inventoried.`,
          ],
        },
      ]);
    },
  );

  it.each([
    ["an empty first member", (archive: Buffer) => [Buffer.alloc(0), archive]],
    [
      "a first header split across members",
      (archive: Buffer) => [archive.subarray(0, 100), archive.subarray(100)],
    ],
  ] as const)(
    "recognizes and reads a gzip tar with %s",
    async (_label, split) => {
      const archive = tarFixture([
        { name: "a.txt", data: "a" },
        { name: "z.txt", data: "z" },
      ]);
      const bytes = Buffer.concat(split(archive).map((part) => gzipSync(part)));
      expect(recognizeTarPrefix(bytes)).toEqual({
        state: "recognized",
        compression: "gzip",
      });
      const result = await read(bytes);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "a.txt",
        "z.txt",
      ]);
      expect(result.metadata).toMatchObject({ end_state: "end-marker" });
    },
  );

  it.each([3072, 14_000])(
    "inventories a gzip tar when a later member has a %i-byte comment",
    async (length) => {
      const archive = tarFixture([{ name: "note.txt", data: "hello" }]);
      const carrier = Buffer.concat([
        gzipSync(archive.subarray(0, 100)),
        withGzipComment(gzipSync(archive.subarray(100)), "c".repeat(length)),
      ]);
      const graph = await inventoryArtifact(
        await write("split.tar.gz", carrier),
      );
      expect(graph.manifest.root_format).toBe("tar");
      expect(graph.coverage.status).toBe("complete");
      expect(
        graph.occurrences.find(
          ({ logical_path }) => logical_path === "note.txt",
        ),
      ).toMatchObject({ hash_status: "verified" });
    },
  );

  it("reads the carrier once across many small gzip members", async () => {
    const archive = tarFixture([
      { name: "a.txt", data: "a".repeat(3000) },
      { name: "z.txt", data: "z" },
    ]);
    const members: Buffer[] = [];
    for (let at = 0; at < archive.length; at += 32)
      members.push(gzipSync(archive.subarray(at, at + 32)));
    const carrier = Buffer.concat(members);
    const handle = await open(await write("many-members.tar.gz", carrier), "r");
    const original = handle.read.bind(handle) as (
      target: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => Promise<{ bytesRead: number; buffer: Buffer }>;
    let carrierBytesRead = 0;
    handle.read = (async (
      target: Buffer,
      offset: number,
      length: number,
      at: number,
    ) => {
      const result = await original(target, offset, length, at);
      carrierBytesRead += result.bytesRead;
      return result;
    }) as typeof handle.read;
    const stream = new GzipTarStream(handle, carrier.length, () => undefined);
    try {
      expect(await stream.read(archive.length + 1)).toEqual(archive);
      expect(carrierBytesRead).toBeLessThanOrEqual(2 * carrier.length);
    } finally {
      stream.close();
      await handle.close();
    }
  });

  it("keeps complete coverage when only zero padding follows a gzip tar", async () => {
    const gzip = gzipTarFixture([{ name: "a.txt", data: "a" }]);
    const result = await read(Buffer.concat([gzip, Buffer.alloc(512)]));
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt"]);
    expect(result.metadata).toMatchObject({
      end_state: "end-marker",
      trailing_nonzero_bytes: 0,
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("uses the resolved GNU long name when classifying directories", async () => {
    const longDir = `${"d/".repeat(60)}dir/`;
    const result = await read(
      tarFixture([
        gnuLongNameMember(longDir),
        { name: "./", type: "5", dialect: "gnu" },
        gnuLongNameMember(`${longDir}historic/`),
        { name: "truncated", type: "\u0000", dialect: "gnu" },
      ]),
    );
    expect(result.entries.map(({ path, kind }) => ({ path, kind }))).toEqual([
      { path: longDir, kind: "directory" },
      { path: `${longDir}historic/`, kind: "directory" },
    ]);
  });
});

it.each([
  ["plain", "skip"],
  ["gzip", "skip"],
  ["gzip", "read"],
] as const)(
  "keeps the %s tar cursor in place on a cancelled %s",
  async (kind, operation) => {
    const bytes = Buffer.from("abcd");
    const carrier = kind === "gzip" ? gzipSync(bytes) : bytes;
    const handle = await open(
      await write("cancelled-cursor.tar", carrier),
      "r",
    );
    const stream =
      kind === "gzip"
        ? new GzipTarStream(handle, carrier.length, () => {})
        : new PlainTarStream(handle, carrier.length);
    const reason = new Error("caller cancelled");
    try {
      expect((await stream.read(1)).equals(Buffer.from("a"))).toBe(true);
      await expect(
        stream[operation](1, AbortSignal.abort(reason)),
      ).rejects.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      expect(stream.position).toBe(1);
      expect((await stream.read(1)).equals(Buffer.from("b"))).toBe(true);
    } finally {
      stream.close();
      await handle.close();
    }
  },
);
