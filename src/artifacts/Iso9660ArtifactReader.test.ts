import { sha256 } from "../../tests/support/sha256.js";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { Iso9660ArtifactReader } from "./Iso9660ArtifactReader.js";
import { DEFAULT_ISO9660_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { classifyArtifactContent } from "./inventory/ArtifactGraphConstruction.js";
import { createArtifactClassificationProbe } from "./ArtifactClassificationProbe.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { pe } from "../domain/binaryTarget.fixture.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  buildFfsFile,
  buildFv,
  buildImage,
} from "../../tests/fixtures/uefiImage.js";
import {
  bothEndian32,
  buildIso9660Image,
  type Iso9660FixtureFile,
} from "../domain/iso9660/iso9660.fixture.js";

const SECTOR = 2048;
const writeCarrier = async (name: string, bytes: Buffer): Promise<string> => {
  const path = join(await createTestTempDirectory("rea-iso9660-"), name);
  await writeFile(path, bytes);
  return path;
};

const setup = pe(0x14c);
const files: readonly Iso9660FixtureFile[] = [
  { path: "README.TXT", bytes: Buffer.from("installer readme\n") },
  {
    path: "bin/setup.exe",
    bytes: setup,
    primaryIdentifier: "SETUP.EXE;1",
  },
  {
    path: "bin/data/payload.bin",
    bytes: Buffer.alloc(3 * SECTOR + 17, 0x5a),
  },
];

const listing = async (path: string) => {
  const reader = new Iso9660ArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    const contents = new Map<string, Buffer>();
    for (const entry of entries)
      if (entry.kind === "file")
        contents.set(entry.path, await buffer(await reader.open(entry)));
    return { entries, contents, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
};

it("classifies an image by its sector 16 descriptor, not its name, when streamed", () => {
  const { bytes } = buildIso9660Image({ files });
  const probe = createArtifactClassificationProbe();
  for (let offset = 0; offset < bytes.length; offset += 4096)
    probe.write(bytes.subarray(offset, offset + 4096));
  expect(
    classifyArtifactContent(
      "media/disk.bin",
      probe.finish(bytes.length),
      bytes.length,
    ),
  ).toMatchObject({ kind: "container", format: "iso9660" });
});

const nmField = (text: string | Buffer, flags: number): Buffer => {
  const data = typeof text === "string" ? Buffer.from(text) : text;
  return Buffer.concat([
    Buffer.from([0x4e, 0x4d, 5 + data.length, 1, flags]),
    data,
  ]);
};
const ceField = (block: number, offset: number, length: number): Buffer => {
  const field = Buffer.alloc(28);
  Buffer.from([0x43, 0x45, 28, 1]).copy(field);
  bothEndian32(field, 4, block);
  bothEndian32(field, 12, offset);
  bothEndian32(field, 20, length);
  return field;
};
const ST = Buffer.from([0x53, 0x54, 4, 1]);

const rockRidgeFile = async ({
  enabled = true,
  fields,
  area = () => ST,
  volumeBlocks,
}: {
  readonly enabled?: boolean;
  readonly fields: (sector: number) => Buffer;
  readonly area?: (sector: number) => Buffer;
  readonly volumeBlocks?: number;
}) => {
  const areaLength = area(0).length;
  const { bytes, layout } = buildIso9660Image({
    files: [{ path: "INSTALLE.TXT", bytes: Buffer.alloc(areaLength) }],
  });
  const root = bytes.readUInt32LE(layout.primaryDescriptor + 158) * SECTOR;
  const selfLength = bytes[root]!;
  if (enabled) {
    bytes.copyWithin(
      root + selfLength + 8,
      root + selfLength,
      root + SECTOR - 8,
    );
    Buffer.from([0x53, 0x50, 7, 1, 0xbe, 0xef, 0, 0]).copy(
      bytes,
      root + selfLength,
    );
    bytes[root] = selfLength + 8;
  }
  const at = layout.primaryRecords.get("INSTALLE.TXT")! + (enabled ? 8 : 0);
  const sector = bytes.readUInt32LE(at + 2);
  area(sector).copy(bytes, sector * SECTOR);
  const length = bytes[at]!;
  const systemUse = fields(sector);
  systemUse.copy(bytes, at + length);
  bytes[at] = length + systemUse.length + (systemUse.length % 2);
  if (volumeBlocks !== undefined)
    bothEndian32(bytes, layout.primaryDescriptor + 80, volumeBlocks);
  const carrier = await writeCarrier("names.iso", bytes);
  const { entries } = await listing(carrier);
  const file = entries.find((entry) => entry.kind === "file")!;
  expect(file.formatMetadata).toMatchObject({ identifier: "INSTALLE.TXT;1" });
  return { ...file, carrier };
};

it("reports a Rock Ridge alternate name, in the record or its continuation areas, only when System Use is enabled", async () => {
  const name = "installer-release-notes.txt";
  const joined = Buffer.concat([
    nmField("installer-", 1),
    nmField("release-notes.txt", 0),
  ]);
  const rest = nmField("release-notes.txt", 0);
  const first = nmField("release-", 1);
  const last = nmField("notes.txt", 0);
  for (const [enabled, fields, area, expected] of [
    [true, () => nmField(name, 0), () => ST, name],
    [true, () => joined, () => ST, name],
    [
      true,
      (sector: number) =>
        Buffer.concat([
          nmField("installer-", 1),
          ceField(sector, 0, ST.length),
          rest,
        ]),
      () => ST,
      name,
    ],
    [false, () => joined, () => ST, undefined],
    [true, () => nmField("installer-", 1), () => ST, undefined],
    [true, () => nmField(name, 2), () => ST, undefined],
    [
      true,
      (sector: number) =>
        Buffer.concat([
          nmField("installer-", 1),
          ceField(sector, 0, rest.length),
        ]),
      () => rest,
      name,
    ],
    [
      true,
      (sector: number) => ceField(sector, 0, nmField(name, 0).length),
      () => nmField(name, 0),
      name,
    ],
    [
      true,
      (sector: number) =>
        Buffer.concat([nmField(name, 0), ceField(sector, 0, rest.length)]),
      () => nmField("other.txt", 0),
      name,
    ],
    [
      true,
      (sector: number) =>
        Buffer.concat([
          nmField("installer-", 1),
          ceField(sector, 0, first.length + 28),
        ]),
      (sector: number) =>
        Buffer.concat([
          first,
          ceField(sector, first.length + 28, last.length),
          last,
        ]),
      name,
    ],
    [true, () => nmField(Buffer.from([0xc3, 0x28]), 0), () => ST, undefined],
  ] as const) {
    const file = await rockRidgeFile({ enabled, fields, area });
    if (expected !== undefined)
      expect(file.formatMetadata).toHaveProperty("rock_ridge_name", expected);
    else expect(file.formatMetadata).not.toHaveProperty("rock_ridge_name");
    expect(file.limitations.join(" ")).not.toContain("Rock Ridge");
  }
});

it("reads a long continuation chain and charges it to directory_bytes", async () => {
  const hops = 40;
  const area = (sector: number) =>
    Buffer.concat(
      Array.from({ length: hops }, (_, index) =>
        index === hops - 1
          ? Buffer.concat([nmField("a", 0), Buffer.alloc(28)])
          : Buffer.concat([
              nmField("a", 1),
              ceField(sector, (index + 1) * 34, 34),
            ]),
      ),
    );
  const listed = await rockRidgeFile({
    fields: (sector) => ceField(sector, 0, 34),
    area,
  });
  expect(listed.formatMetadata).toHaveProperty(
    "rock_ridge_name",
    "a".repeat(hops),
  );
  const required = SECTOR + SECTOR + hops * 34;
  const entriesWithin = async (directory_bytes: number) => {
    const reader = new Iso9660ArtifactReader(
      listed.carrier,
      undefined,
      undefined,
      { ...DEFAULT_ISO9660_READER_LIMITS, directory_bytes },
    );
    try {
      return await collectEntries(reader);
    } finally {
      await reader.close();
    }
  };
  await expect(entriesWithin(required)).resolves.toHaveLength(1);
  await expect(entriesWithin(required - 1)).rejects.toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.iso9660.directory_bytes",
      effective_value: required - 1,
      required_value: required,
    },
  });
});

it("omits a Rock Ridge name whose continuation area cannot be read and says why", async () => {
  const head = nmField("installer-", 1);
  const disagreeing = (sector: number) => {
    const field = ceField(sector, 0, 34);
    field.writeUInt32BE(sector + 1, 8);
    return Buffer.concat([head, field]);
  };
  const imageBlocks = (sector: number) => sector + 1;
  const pastFile = await rockRidgeFile({
    fields: (sector) =>
      Buffer.concat([head, ceField(imageBlocks(sector), 0, 10)]),
    volumeBlocks: 4096,
  });
  expect(pastFile.formatMetadata).not.toHaveProperty("rock_ridge_name");
  expect(pastFile.limitations.join(" ")).toContain(
    "lies past the end of the file;",
  );
  for (const [fields, area, reason] of [
    [
      disagreeing,
      () => nmField("release-notes.txt", 0),
      "is stored with little-endian and big-endian copies that disagree",
    ],
    [
      () => Buffer.concat([head, ceField(0, 2040, 20)]),
      () => ST,
      "crosses its logical block",
    ],
    [
      () => Buffer.concat([head, ceField(0x7fffffff, 0, 10)]),
      () => ST,
      "lies past the end of the volume",
    ],
    [
      (sector: number) => Buffer.concat([head, ceField(sector, 0, 34)]),
      (sector: number) =>
        Buffer.concat([nmField("a", 1), ceField(sector, 0, 34)]),
      "repeats an area already read for this record",
    ],
  ] as const) {
    const file = await rockRidgeFile({ fields, area });
    expect(file.formatMetadata).not.toHaveProperty("rock_ridge_name");
    expect(file.limitations.join(" ")).toContain(reason);
    expect(file.limitations.join(" ")).toContain(
      "rock_ridge_name is omitted and any alternate name continued there is unknown.",
    );
  }
});

it("charges an assembled Rock Ridge name to the path_bytes allowance", async () => {
  const name = `${"n".repeat(1500)}.txt`;
  const pieces = name.match(/.{1,200}/gu)!;
  const area = Buffer.concat(
    pieces.map((piece, index) =>
      nmField(piece, index === pieces.length - 1 ? 0 : 1),
    ),
  );
  const listed = await rockRidgeFile({
    fields: (sector) => ceField(sector, 0, area.length),
    area: () => area,
  });
  expect(listed.formatMetadata).toHaveProperty("rock_ridge_name", name);
  const required =
    Buffer.byteLength(listed.path) +
    Buffer.byteLength(listed.sourcePath ?? "") +
    name.length;
  const entriesWithin = async (path_bytes: number) => {
    const reader = new Iso9660ArtifactReader(
      listed.carrier,
      undefined,
      undefined,
      { ...DEFAULT_ISO9660_READER_LIMITS, path_bytes },
    );
    try {
      return await collectEntries(reader);
    } finally {
      await reader.close();
    }
  };
  await expect(entriesWithin(required)).resolves.toHaveLength(1);
  await expect(entriesWithin(required - 1)).rejects.toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.iso9660.path_bytes",
      effective_value: required - 1,
      required_value: required,
    },
  });
});

it("lists the same tree from primary and Joliet names, with Joliet spellings winning", async () => {
  const primary = await listing(
    await writeCarrier("primary.iso", buildIso9660Image({ files }).bytes),
  );
  const joliet = await listing(
    await writeCarrier(
      "joliet.iso",
      buildIso9660Image({ files, joliet: true }).bytes,
    ),
  );
  const shape = (rows: typeof primary.entries) =>
    rows.map(({ path, kind, declaredSize }) => ({ path, kind, declaredSize }));
  expect(shape(joliet.entries)).toEqual([
    { path: "bin", kind: "directory", declaredSize: SECTOR },
    { path: "README.TXT", kind: "file", declaredSize: 17 },
    { path: "bin/data", kind: "directory", declaredSize: SECTOR },
    { path: "bin/setup.exe", kind: "file", declaredSize: setup.length },
    {
      path: "bin/data/payload.bin",
      kind: "file",
      declaredSize: 3 * SECTOR + 17,
    },
  ]);
  expect(shape(primary.entries)).toEqual(
    shape(joliet.entries).map((row) =>
      row.path === "bin/setup.exe" ? { ...row, path: "bin/SETUP.EXE" } : row,
    ),
  );
  expect(joliet.metadata).toMatchObject({
    kind: "iso9660",
    name_source: "joliet",
    joliet_level: 3,
    directory_count: 2,
    file_count: 3,
  });
  expect(primary.metadata).toMatchObject({
    name_source: "primary",
    joliet_level: null,
  });
  for (const file of files)
    expect(sha256(joliet.contents.get(file.path)!), file.path).toBe(
      sha256(file.bytes),
    );
  expect(
    joliet.entries.find(({ path }) => path === "bin/setup.exe")?.sourcePath,
  ).toBe("bin/setup.exe;1");
});

it("reads a Joliet tree whose .. records describe their own directory, as libisofs writes them", async () => {
  const selfParent = (joliet: boolean): Buffer => {
    const { bytes, layout } = buildIso9660Image({ files, joliet });
    for (const path of ["bin", "bin/data"]) {
      const self = layout.directoryBlocks.get(path)! * SECTOR;
      bytes.copy(bytes, self + 34 + 2, self + 2, self + 18);
    }
    return bytes;
  };
  const joliet = await listing(
    await writeCarrier("libisofs.iso", selfParent(true)),
  );
  expect(joliet.metadata).toMatchObject({
    name_source: "joliet",
    directory_count: 2,
    file_count: 3,
  });
  for (const file of files)
    expect(sha256(joliet.contents.get(file.path)!), file.path).toBe(
      sha256(file.bytes),
    );
  await expect(
    listing(await writeCarrier("primary.iso", selfParent(false))),
  ).rejects.toMatchObject({ reason: "malformed" });
});

it("inventories volume facts and classifies an extracted executable child", async () => {
  const path = await writeCarrier(
    "installer.iso",
    buildIso9660Image({ files, joliet: true, elTorito: true }).bytes,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("iso9660");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations.join(" ")).toContain(
    "The primary directory tree (root extent at block",
  );
  expect(snapshot.limitations.join(" ")).toContain("Rock Ridge");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "iso9660",
    volume_identifier: "REA_TEST",
    logical_block_size: 2048,
    el_torito_boot_record: true,
    creation_date: "2024-01-02T03:04:05.00+01:00",
  });
  const exe = snapshot.occurrences.find(
    (row) => row.logical_path === "bin/setup.exe",
  );
  expect(exe).toMatchObject({
    artifact_format: "pe",
    hash_status: "verified",
    source_path: "bin/setup.exe;1",
    format_metadata: { kind: "iso9660-entry", extent_layout: "contiguous" },
  });
  expect(
    snapshot.nodes.find((node) => node.artifact_id === exe?.artifact_id)
      ?.sha256,
  ).toBe(sha256(setup));
});

it("lists an empty file whose extent is the unallocated sentinel", async () => {
  for (const joliet of [false, true]) {
    const { bytes, layout } = buildIso9660Image({
      files: [
        { path: "empty.txt", bytes: Buffer.alloc(0) },
        { path: "full.txt", bytes: Buffer.from("full") },
      ],
      joliet,
    });
    for (const records of [layout.primaryRecords, layout.jolietRecords]) {
      const record = records.get("empty.txt");
      if (record === undefined) continue;
      bytes.writeUInt32LE(0xfffffff0, record + 2);
      bytes.writeUInt32BE(0xfffffff0, record + 6);
    }
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("empty.iso", bytes),
    );
    expect(snapshot.manifest.root_format).toBe("iso9660");
    const empty = snapshot.occurrences.find(
      (row) => row.logical_path === "empty.txt",
    );
    expect(empty).toMatchObject({ declared_size: 0, hash_status: "verified" });
    expect(JSON.stringify(empty)).toContain("unallocated extent sentinel");
    const full = snapshot.occurrences.find(
      (row) => row.logical_path === "full.txt",
    );
    expect(full).toMatchObject({ hash_status: "verified" });
  }
});

it("concatenates contiguous and separated extents and refuses interleaved files", async () => {
  const big = Buffer.concat([Buffer.alloc(SECTOR, 1), Buffer.alloc(9, 2)]);
  const path = await writeCarrier(
    "extents.iso",
    buildIso9660Image({
      files: [
        { path: "big.bin", bytes: big, extents: [SECTOR, 9] },
        {
          path: "split.bin",
          bytes: big,
          extents: [SECTOR, 9],
          fragmented: true,
        },
        { path: "units.bin", bytes: Buffer.from("units"), interleaved: true },
      ],
    }).bytes,
  );
  const reader = new Iso9660ArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(
      (await buffer(await reader.open(byPath.get("big.bin")!))).equals(big),
    ).toBe(true);
    expect(byPath.get("big.bin")?.formatMetadata).toMatchObject({
      extent_count: 2,
      extent_layout: "contiguous",
      file_flags: 0x80,
    });
    for (const [name, layout] of [
      ["split.bin", "fragmented"],
      ["units.bin", "interleaved"],
    ] as const) {
      const entry = byPath.get(name)!;
      expect(entry.formatMetadata).toMatchObject({ extent_layout: layout });
      expect(entry.limitations.join(" ")).toContain(
        layout === "interleaved"
          ? "interleaved"
          : "source_location covers only its first extent",
      );
      await expect(
        reader.open({ ...entry, adapterKey: "foreign" }),
      ).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "foreign-entry",
      });
      await expect(
        reader.open({
          ...byPath.get("big.bin")!,
          formatMetadata: entry.formatMetadata!,
        }),
      ).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "entry-metadata",
      });
      if (layout === "fragmented") {
        expect(entry).not.toHaveProperty("separatedExtents");
        expect((await buffer(await reader.open(entry))).equals(big)).toBe(true);
      } else
        await expect(reader.open(entry)).rejects.toMatchObject({
          reason: "unavailable",
          limitation: entry.limitations[0],
        });
    }
    await appendFile(path, Buffer.alloc(SECTOR));
    for (const name of ["big.bin", "split.bin", "units.bin"])
      await expect(reader.open(byPath.get(name)!), name).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "container-identity",
      });
  } finally {
    await reader.close();
  }
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "units.bin"),
  ).toMatchObject({
    hash_status: "unavailable",
    limitations: [expect.stringContaining("interleaved")],
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "big.bin"),
  ).toMatchObject({ hash_status: "verified" });
});

it("serves the first section's own carrier range when a later section is interleaved", async () => {
  const head = Buffer.alloc(SECTOR, 3);
  const { bytes, layout } = buildIso9660Image({
    files: [
      {
        path: "mixed.bin",
        bytes: Buffer.concat([head, Buffer.from("tail")]),
        extents: [SECTOR, 4],
      },
    ],
  });
  const first = layout.primaryRecords.get("mixed.bin")!;
  const second = first + bytes[first]!;
  bytes[second + 26] = 1;
  bytes[second + 27] = 1;
  const reader = new Iso9660ArtifactReader(
    await writeCarrier("mixed.iso", bytes),
  );
  try {
    const entries = await collectEntries(reader);
    const entry = entries.find(({ path }) => path === "mixed.bin")!;
    expect(entry).toMatchObject({
      byteOffset: layout.fileOffsets.get("mixed.bin"),
      byteLength: SECTOR,
      formatMetadata: { extent_count: 2, extent_layout: "interleaved" },
    });
    expect(entry.limitations[0]).toContain("interleaved");
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "unavailable",
    });
  } finally {
    await reader.close();
  }
});

it("cancels an unconsumed separated member and can read it again", async () => {
  const first = 256 * 1024;
  const contents = Buffer.concat([Buffer.alloc(first, 1), Buffer.from("tail")]);
  const path = await writeCarrier(
    "cancel.iso",
    buildIso9660Image({
      files: [
        {
          path: "split.bin",
          bytes: contents,
          extents: [first, 4],
          fragmented: true,
        },
      ],
    }).bytes,
  );
  const reader = new Iso9660ArtifactReader(path);
  try {
    for await (const entry of reader.entries()) {
      const controller = new AbortController();
      const stream = await reader.open(entry, controller.signal);
      const failure = new Promise<unknown>((resolve) =>
        stream.once("error", resolve),
      );
      const reason = new Error("cancel the separated member");
      controller.abort(reason);
      await expect(failure).resolves.toMatchObject({
        reason: "cancelled",
        cause: reason,
      });
      expect((await buffer(await reader.open(entry))).equals(contents)).toBe(
        true,
      );
    }
  } finally {
    await reader.close();
  }
});

it("charges repeated separated ranges to the plaintext budget", async () => {
  const sections = 800;
  const { bytes, layout } = buildIso9660Image({
    files: [
      { path: "keep.txt", bytes: Buffer.from("keep") },
      {
        path: "alias.bin",
        bytes: Buffer.alloc(sections * SECTOR),
        extents: Array.from({ length: sections }, () => SECTOR),
      },
    ],
  });
  const first = layout.primaryRecords.get("alias.bin")!;
  const location = bytes.readUInt32LE(first + 2);
  const identifier = bytes.subarray(
    first + 33,
    first + 33 + bytes[first + 32]!,
  );
  let at = first;
  for (let rewritten = 0; rewritten < sections;) {
    if (bytes[at] === 0) {
      at = (Math.floor(at / SECTOR) + 1) * SECTOR;
      continue;
    }
    if (bytes.subarray(at + 33, at + 33 + bytes[at + 32]!).equals(identifier)) {
      bytes.writeUInt32LE(location, at + 2);
      bytes.writeUInt32BE(location, at + 6);
      bytes.writeUInt32LE(sections * SECTOR, at + 10);
      bytes.writeUInt32BE(sections * SECTOR, at + 14);
      rewritten += 1;
    }
    at += bytes[at]!;
  }
  const reader = new Iso9660ArtifactReader(
    await writeCarrier("alias.iso", bytes),
  );
  try {
    await expect(async () => {
      for await (const _entry of reader.entries()) {
        throw new Error("Expansion must be admitted before yielding entries");
      }
    }).rejects.toMatchObject({ reason: "limit" });
  } finally {
    await reader.close();
  }
});

it("renames unsafe identifiers and keeps the stored identifier as source_path", async () => {
  const path = await writeCarrier(
    "unsafe.iso",
    buildIso9660Image({
      files: [
        { path: "a.txt", bytes: Buffer.from("1") },
        { path: "b.txt", bytes: Buffer.from("2"), primaryIdentifier: "..;1" },
        {
          path: "c.txt",
          bytes: Buffer.from("3"),
          primaryIdentifier: "a.txt;1",
        },
      ],
    }).bytes,
  );
  const { entries } = await listing(path);
  expect(
    entries.map(({ path: logical, sourcePath }) => ({ logical, sourcePath })),
  ).toEqual([
    { logical: "a.txt", sourcePath: "a.txt;1" },
    { logical: "entry-1", sourcePath: "..;1" },
    { logical: "a.txt-2", sourcePath: "a.txt;1" },
  ]);
  expect(entries[1]?.limitations.join(" ")).toContain("entry-1");
});

it("lists a primary identifier with bytes above 0x7F with an undeclared-charset limitation", async () => {
  const { entries } = await listing(
    await writeCarrier(
      "latin.iso",
      buildIso9660Image({
        files: [
          { path: "plain.txt", bytes: Buffer.from("p") },
          {
            path: "cafe.txt",
            bytes: Buffer.from("c"),
            primaryIdentifier: "CAF\u00c9.TXT;1",
          },
        ],
      }).bytes,
    ),
  );
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  expect(byPath.get("CAF\u00c9.TXT")?.limitations).toEqual([
    "ISO 9660 primary identifier has bytes above 0x7F, which ECMA-119 does not assign; they are shown as Latin-1 and the intended characters are unknown.",
  ]);
  expect(byPath.get("plain.txt")?.limitations).toEqual([]);
});

it("keeps the ISO tree when a file inside the first MiB is a UEFI firmware volume", async () => {
  const firmware = buildImage({
    volumes: [
      buildFv({
        files: [
          buildFfsFile({
            guid: "9e21fd93-9c72-4c15-8c4b-e77f9db8d4d2",
            typeCode: 0x07,
            payload: Buffer.from("driver bytes", "ascii"),
          }),
        ],
      }).buffer,
    ],
  });
  const { bytes, layout } = buildIso9660Image({
    files: [
      { path: "README.TXT", bytes: Buffer.from("media\n") },
      { path: "firmware/bios.fd", bytes: firmware },
    ],
  });
  expect(layout.fileOffsets.get("firmware/bios.fd")).toBeLessThan(1 << 20);
  const path = await writeCarrier("media.bin", bytes);

  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("iso9660");
  const paths = snapshot.occurrences.map((row) => row.logical_path);
  expect(paths).toEqual(
    expect.arrayContaining([".", "README.TXT", "firmware/bios.fd"]),
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  const child = snapshot.occurrences.find(
    (row) => row.logical_path === "firmware/bios.fd",
  );
  expect(child).toMatchObject({ entry_kind: "file", hash_status: "verified" });
  expect(
    snapshot.nodes.find((node) => node.artifact_id === child?.artifact_id)
      ?.sha256,
  ).toBe(sha256(firmware));
  const directory = snapshot.occurrences.find(
    (row) => row.logical_path === "firmware",
  );
  expect(directory?.parent_occurrence_id).toBe(root?.occurrence_id);
  expect(child?.parent_occurrence_id).toBe(directory?.occurrence_id);
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "iso9660" },
  });
});
