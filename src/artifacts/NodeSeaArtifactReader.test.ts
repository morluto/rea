import { bufferByteSource } from "../domain/byteSource.js";
import { artifactFileByteSource } from "./ArtifactFileRange.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { createReader } from "./inventory/reader.js";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import * as artifactPaths from "../resources/ArtifactPaths.js";

import { NodeSeaArtifactReader } from "./NodeSeaArtifactReader.js";
import { artifactFormatDescriptor } from "./artifactFormats.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import {
  NODE_SEA_FUSE_HASH,
  NODE_SEA_FIXTURE_MAGIC,
  buildNodeSeaBlob,
  nodeSeaElf,
  nodeSeaMachO,
  nodeSeaPe,
  nodeSeaUniversal,
} from "./nodeSea/NodeSea.fixture.js";
import {
  elfNote,
  elfNoteFixture,
  withElf64DirectSectionCount,
} from "../native/elf/ElfNotes.fixture.js";
import { peResourceFixture } from "../domain/pe/peResources.fixture.js";
import { locateNodeSea } from "./nodeSea/NodeSeaLocation.js";
import * as nodeSeaLocation from "./nodeSea/NodeSeaLocation.js";
import { observeNodeSeaFuseMatches } from "./nodeSea/NodeSeaBlob.js";
import { MAX_INSPECT_PE_FILE_BYTES } from "../domain/native/peResources.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../tests/fixtures/universalMacho.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { classifyAndHashRootForInventory } from "./inventory/classify.js";
import {
  DEFAULT_NODE_SEA_READER_LIMITS,
  resolveArtifactReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { interceptFileHandles } from "../../tests/support/interceptFileHandles.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-node-sea-", name, bytes);

const script = 'console.log("rea-node-sea")\n';
const populated = {
  codePath: "app/main.js",
  main: script,
  codeCache: Buffer.from("cache"),
  assets: [{ name: "assets/message.txt", body: "hello" }],
  execArgv: ["--no-warnings"],
  disableExperimentalSeaWarning: true,
  fuse: "set" as const,
};

it("rechecks a lower SEA policy instead of reusing an earlier admitted decode", async () => {
  const path = await writeCarrier(
    "sea-policy",
    nodeSeaElf({ execArgv: ["one", "two"], fuse: "set" }),
  );
  const scope = closedAfterTest(new ArtifactResourceScope());
  await scope.run(async () => {
    const classified = await classifyAndHashRootForInventory(
      path,
      false,
      await stat(path),
      { resourceScope: scope },
    );
    const source = classified.rootSource;
    if (source !== undefined) scope.addCloseHook(() => source.owner.close());
    const admitted = classified.readerAdmission;
    if (
      admitted === undefined ||
      !("kind" in admitted) ||
      admitted.kind !== "node-sea"
    )
      throw new Error("Expected a production Node SEA admission");
    const refused = new NodeSeaArtifactReader(path, admitted, {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      argument_count: 1,
    });
    try {
      await expect(collectEntries(refused)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.node_sea.argument_count",
          effective_value: 1,
          required_value: 2,
        },
      });
    } finally {
      await refused.close();
    }
    const recovered = new NodeSeaArtifactReader(path, admitted, {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      argument_count: 2,
    });
    try {
      await collectEntries(recovered);
      expect(recovered.formatMetadata()?.exec_argv).toEqual(["one", "two"]);
    } finally {
      await recovered.close();
    }
  });
});

it("locates SEA after a long unrelated ELF note owner without admitting its text", async () => {
  const notes = Buffer.concat([
    elfNote("vendor".repeat(700), 1, Buffer.from("unrelated")),
    elfNote(
      "NODE_SEA_BLOB",
      0,
      buildNodeSeaBlob({ main: script, codePath: "sea.js" }),
    ),
  ]);
  const path = await writeCarrier(
    "long-note-owner",
    elfNoteFixture({ notes, ownership: "program", type: 2 }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("node-sea");
  expect(snapshot.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "sea.js",
      declared_size: Buffer.byteLength(script),
    }),
  );
});

it("applies selected aggregate work before yielding SEA members", async () => {
  const path = await writeCarrier(
    "sea-expanded",
    nodeSeaElf({
      main: "hello",
      assets: [{ name: "data", body: "world" }],
      fuse: "set",
    }),
  );
  const refused = new NodeSeaArtifactReader(
    path,
    undefined,
    DEFAULT_NODE_SEA_READER_LIMITS,
    4,
  );
  try {
    await expect(collectEntries(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 4,
        required_value: 10,
      },
    });
  } finally {
    await refused.close();
  }
  const recovered = closedAfterTest(
    new NodeSeaArtifactReader(
      path,
      undefined,
      DEFAULT_NODE_SEA_READER_LIMITS,
      10,
    ),
  );
  expect(await collectEntries(recovered)).toHaveLength(2);
});

it.each([
  ["mach-o", nodeSeaMachO(populated)],
  ["elf", nodeSeaElf(populated)],
  ["pe", nodeSeaPe(populated)],
] as const)("inventories a %s Node SEA carrier", async (carrier, bytes) => {
  const path = await writeCarrier(`sea-${carrier}`, bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("node-sea");
  expect(snapshot.coverage.status).toBe("complete");
  const limitation = artifactFormatDescriptor("node-sea")?.readerLimitation;
  if (limitation === undefined) throw new Error("Missing Node SEA limitation");
  expect(snapshot.limitations).toContain(limitation);
  expect(limitation).toMatch(/snapshots.*code cache.*not deserialized/iu);
  expect(limitation).toMatch(/application.*not executed/iu);
  expect(snapshot.limitations).not.toContainEqual(
    expect.stringMatching(/NODE_SEA_FUSE sentinel.*unset/iu),
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({ artifact_kind: "container" });
  expect(root?.format_metadata).toMatchObject({
    kind: "node-sea",
    magic: NODE_SEA_FIXTURE_MAGIC,
    carrier,
    code_path: "app/main.js",
    disable_experimental_sea_warning: true,
    use_snapshot: false,
    use_code_cache: true,
    include_assets: true,
    include_exec_argv: true,
    exec_argv: ["--no-warnings"],
    exec_argv_extension: "env",
    fuse_state: "set",
    fuse_sentinel: `NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH}:1`,
    fuse_contradiction: null,
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "app/main.js"),
  ).toMatchObject({
    artifact_kind: "javascript",
    artifact_format: "javascript-bundle",
    format_metadata: { kind: "node-sea-entry", role: "main-script" },
  });
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "__node_sea__/code-cache",
    ),
  ).toMatchObject({
    artifact_format: "file",
    format_metadata: { role: "code-cache" },
  });
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "assets/message.txt",
    ),
  ).toMatchObject({ format_metadata: { role: "asset" } });
  const scriptNode = snapshot.nodes.find(
    (node) => node.size === Buffer.byteLength(script),
  );
  expect(scriptNode).toBeDefined();
  const direct = closedAfterTest(new NodeSeaArtifactReader(path));
  for await (const entry of direct.entries()) {
    const occurrence = snapshot.occurrences.find(
      (row) => row.logical_path === entry.path,
    );
    expect(occurrence?.format_metadata).toEqual(entry.formatMetadata);
    const member = await buffer(await direct.open(entry));
    expect(
      snapshot.nodes.find(
        (node) => node.artifact_id === occurrence?.artifact_id,
      ),
    ).toMatchObject({
      sha256: createHash("sha256").update(member).digest("hex"),
      size: member.length,
    });
  }
  expect(direct.formatMetadata()).toEqual(root?.format_metadata);
});

it("accepts the __NODE_SEA segment spelling and a universal Mach-O slice", async () => {
  const underscored = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "underscored",
      nodeSeaMachO({ ...populated, segmentName: "__NODE_SEA" }),
    ),
  );
  expect(underscored.manifest.root_format).toBe("node-sea");
  const universal = await scanCanonicalArtifactInventory(
    await writeCarrier("universal", nodeSeaUniversal(populated)),
  );
  expect(universal.manifest.root_format).toBe("node-sea");
  expect(
    universal.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ carrier: "mach-o", fuse_state: "set" });
});

it.each(["cpu-type", "cpu-subtype"] as const)(
  "requires a matching FAT %s for a Node SEA section claim",
  async (field) => {
    const candidate = {
      bytes: nodeSeaMachO(populated),
      cpuType: CPU_ARM64,
      cpuSubtype: 0,
    };
    const conflicting = {
      ...candidate,
      ...(field === "cpu-type"
        ? { tableCpuType: CPU_X86_64 }
        : { tableCpuSubtype: 1 }),
    };
    const locate = async (
      bytes: Buffer,
      limits = DEFAULT_NODE_SEA_READER_LIMITS,
    ) => {
      const handle = await open(
        await writeCarrier("fat-sea-identity", bytes),
        "r",
      );
      try {
        return await locateNodeSea(
          artifactFileByteSource(handle, bytes.length),
          undefined,
          limits,
        );
      } finally {
        await handle.close();
      }
    };
    const matching = universalMacho([candidate]);
    expect(await locate(matching.bytes)).toMatchObject({
      carrier: "mach-o",
      blobOffset:
        matching.slices[0]!.offset + candidate.bytes.readUInt32LE(32 + 72 + 48),
    });
    const wrong = universalMacho([conflicting]);
    await expect(locate(wrong.bytes)).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining("CPU type/subtype disagrees"),
    });
    const unrelated = {
      ...conflicting,
      bytes: nodeSeaMachO({ segmentName: "__DATA", sectionName: "__notes" }),
    };
    expect(await locate(universalMacho([unrelated]).bytes)).toBeUndefined();
    const sibling = {
      ...candidate,
      bytes: nodeSeaMachO({
        ...populated,
        main: "console.log('independent');",
      }),
    };
    const mixed = universalMacho([conflicting, sibling]);
    expect(await locate(mixed.bytes)).toMatchObject({
      carrier: "mach-o",
      blobOffset:
        mixed.slices[1]!.offset + sibling.bytes.readUInt32LE(32 + 72 + 48),
    });
    const oversizedCommands = nodeSeaMachO({
      ...populated,
      extraBlobs: [buildNodeSeaBlob({ main: "console.log(2);" })],
    });
    const limited = universalMacho([
      { ...conflicting, bytes: oversizedCommands },
      sibling,
    ]);
    expect(
      await locate(limited.bytes, {
        ...DEFAULT_NODE_SEA_READER_LIMITS,
        recognition_load_command_bytes: sibling.bytes.readUInt32LE(20),
      }),
    ).toMatchObject({
      carrier: "mach-o",
      blobOffset:
        limited.slices[1]!.offset + sibling.bytes.readUInt32LE(32 + 72 + 48),
    });
  },
);

it("reads a 28-byte FAT header without borrowing the following padding", async () => {
  const thin = Buffer.alloc(28);
  thin.writeUInt32LE(0xfeedface, 0);
  thin.writeUInt32LE(2, 12);
  const good = nodeSeaMachO(populated);
  const fixture = universalMacho([
    { bytes: thin, cpuType: 7, cpuSubtype: 3 },
    { bytes: good, cpuType: CPU_ARM64, cpuSubtype: 0 },
  ]);
  const short = fixture.slices[0]!;
  const sibling = fixture.slices[1]!;
  fixture.bytes.fill(0xa5, short.offset + short.size, sibling.offset);

  const handle = await open(
    await writeCarrier("short-fat-header", fixture.bytes),
    "r",
  );
  const read = vi.spyOn(handle, "read");
  try {
    expect(
      await locateNodeSea(artifactFileByteSource(handle, fixture.bytes.length)),
    ).toMatchObject({
      carrier: "mach-o",
      blobOffset: sibling.offset + good.readUInt32LE(32 + 72 + 48),
    });
    const beforeSibling = read.mock.calls.flatMap((args) => {
      const [, , length, offset]: readonly unknown[] = args;
      return typeof offset === "number" &&
        typeof length === "number" &&
        offset >= short.offset &&
        offset < sibling.offset
        ? [{ offset, length }]
        : [];
    });
    expect(beforeSibling).toContainEqual({
      offset: short.offset,
      length: thin.length,
    });
    expect(
      beforeSibling.every(
        ({ offset, length }) => offset + length <= short.offset + short.size,
      ),
    ).toBe(true);
  } finally {
    read.mockRestore();
    await handle.close();
  }
});

it("reads a 32-bit and a big-endian Mach-O section", async () => {
  for (const bytes of [
    nodeSeaMachO({ ...populated, bits: 32 }),
    nodeSeaMachO({ ...populated, littleEndian: false }),
  ]) {
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("macho-variant", bytes),
    );
    expect(snapshot.manifest.root_format).toBe("node-sea");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "app/main.js"),
    ).toMatchObject({ artifact_format: "javascript-bundle" });
  }
});

it.each([
  ["zero-fill", (bytes: Buffer) => bytes.writeUInt32LE(0x1, 32 + 72 + 64)],
  ["file extent", (bytes: Buffer) => bytes.writeBigUInt64LE(1n, 32 + 48)],
  [
    "virtual extent",
    (bytes: Buffer) => bytes.writeBigUInt64LE(1n, 32 + 72 + 32),
  ],
] as const)(
  "refuses a named Mach-O SEA section with invalid %s backing",
  async (reason, change) => {
    const bytes = nodeSeaMachO();
    change(bytes);
    const handle = closedAfterTest(
      await open(await writeCarrier("macho-backing", bytes), "r"),
    );
    await expect(
      locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining(reason),
    });
  },
);

it.each(["thin", "universal"] as const)(
  "requires a named SEA segment to fit its %s Mach-O image before charging blob bytes",
  async (carrier) => {
    const image =
      carrier === "thin"
        ? nodeSeaMachO(populated)
        : nodeSeaUniversal(populated);
    const sliceOffset = carrier === "thin" ? 0 : image.readUInt32BE(16);
    const sliceSize = image.length - sliceOffset;
    const valid =
      carrier === "thin" ? image : Buffer.concat([image, Buffer.alloc(1)]);
    const malformed = Buffer.from(valid);
    const segment = sliceOffset + 32;
    const payloadOffset = malformed.readBigUInt64LE(segment + 40);
    const blobLength = Number(malformed.readBigUInt64LE(segment + 72 + 40));
    const limits = {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      blob_bytes: blobLength - 1,
    };
    const impossibleLength = BigInt(sliceSize) - payloadOffset + 1n;
    malformed.writeBigUInt64LE(impossibleLength, segment + 32);
    malformed.writeBigUInt64LE(impossibleLength, segment + 48);

    const locate = async (bytes: Buffer) => {
      const handle = await open(
        await writeCarrier("macho-segment", bytes),
        "r",
      );
      try {
        return await locateNodeSea(
          artifactFileByteSource(handle, bytes.length),
          undefined,
          limits,
        );
      } finally {
        await handle.close();
      }
    };
    await expect(locate(valid)).rejects.toMatchObject({ reason: "limit" });
    await expect(locate(malformed)).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining("segment range is outside the file"),
    });
  },
);

it("keeps a snapshot body opaque and retains the code path", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "snapshot",
      nodeSeaElf({
        codePath: "sea.js",
        snapshot: Buffer.from("snap-bytes"),
        fuse: "set",
      }),
    ),
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    use_snapshot: true,
    code_path: "sea.js",
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "sea.js"),
  ).toBeUndefined();
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "__node_sea__/snapshot",
    ),
  ).toMatchObject({
    artifact_format: "file",
    format_metadata: { role: "snapshot" },
  });
});

const UNSET_FUSE = `NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH}:0`;

it.each([
  ["only invalid fuse spellings", null],
  ["identical unset fuses across read boundaries", UNSET_FUSE],
] as const)("classifies a SEA carrier with %s", async (_, sentinel) => {
  const base = nodeSeaElf({ main: script });
  const split = 64 * 1024;
  const bytes =
    sentinel === null
      ? Buffer.concat([
          base,
          Buffer.from(
            `NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH.toUpperCase()}:0\0NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH}:2`,
          ),
        ])
      : Buffer.alloc(split * 2 + sentinel.length);
  if (sentinel !== null) {
    base.copy(bytes);
    const carried = sentinel.length - 1;
    bytes.write(sentinel, split - carried);
    bytes.write(sentinel, split * 2 - carried);
  }
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("fuse", bytes),
  );
  const metadata = snapshot.occurrences.find(
    (row) => row.logical_path === ".",
  )?.format_metadata;
  if (metadata?.kind !== "node-sea")
    throw new Error("Expected a Node SEA carrier");
  expect(metadata).toMatchObject({
    fuse_state: sentinel === null ? "absent" : "unset",
    fuse_sentinel: sentinel,
    fuse_contradiction: observeNodeSeaFuseMatches(
      sentinel === null ? [] : [sentinel],
    ).fuseContradiction,
  });
  expect(snapshot.limitations).toContain(metadata.fuse_contradiction);
  expect(snapshot.coverage.status).toBe("complete");
});

it.each([
  ["only the fuse prefix", "NODE_SEA_FUSE_", "absent"],
  [
    "a partial hash",
    `NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH.slice(0, 16)}`,
    "absent",
  ],
  [
    "a hash cut before its state digit",
    `NODE_SEA_FUSE_${NODE_SEA_FUSE_HASH}:`,
    "absent",
  ],
  [
    "a fuse prefix after conflicting complete fuses",
    "NODE_SEA_FUSE_",
    "conflicting",
  ],
] as const)(
  "reports a file ending inside a fuse sentinel with %s as truncated",
  async (_, prefix, fuse) => {
    const base = nodeSeaElf({ main: script, fuse });
    for (const offset of [base.length, 64 * 1024 - prefix.length + 1]) {
      const bytes = Buffer.alloc(offset + prefix.length);
      base.copy(bytes);
      bytes.write(prefix, offset);
      const path = await createTestTempFile(
        "rea-node-sea-cut-fuse-",
        "sea",
        bytes,
      );
      const reader = new NodeSeaArtifactReader(path);
      try {
        await expect(collectEntries(reader)).rejects.toMatchObject({
          reason: "truncated",
          parseFailure: {
            kind: "truncated",
            format: "node-sea",
            offset,
            field: "fuse",
            extent: { availableBytes: prefix.length, requiredBytes: 48 },
          },
          message: `Node SEA fuse sentinel at file offset ${String(offset)} is truncated.`,
        });
      } finally {
        await reader.close();
      }
    }
  },
);

it("reports disagreeing PE fuse sentinels after identical repeats", async () => {
  for (const bit of ["0", "1"]) {
    const different = `NODE_SEA_FUSE_${"a".repeat(32)}:${bit}`;
    const image = Buffer.concat([
      nodeSeaPe(),
      Buffer.from([UNSET_FUSE, UNSET_FUSE, different].join("\0")),
    ]);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("conflict", image),
    );
    const metadata = snapshot.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    if (metadata?.kind !== "node-sea")
      throw new Error("Expected a Node SEA carrier");
    expect(metadata, `conflict with fuse bit ${bit}`).toMatchObject({
      fuse_state: "conflicting",
      fuse_sentinel: null,
      fuse_contradiction: observeNodeSeaFuseMatches([UNSET_FUSE, different])
        .fuseContradiction,
    });
    expect(snapshot.limitations).toContain(metadata.fuse_contradiction);
  }
});

it("leaves a Mach-O, ELF, or PE without a SEA slot in its native format", async () => {
  const mach = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "plain-macho",
      nodeSeaMachO({
        segmentName: "__TEXT",
        sectionName: "__text",
        blob: Buffer.from("text"),
      }),
    ),
  );
  expect(mach.manifest.root_format).toBe("mach-o");
  const elf = await scanCanonicalArtifactInventory(
    await writeCarrier("plain-elf", elfNoteFixture({ type: 2 })),
  );
  expect(elf.manifest.root_format).toBe("elf");
  const pe = await scanCanonicalArtifactInventory(
    await writeCarrier("plain-pe", peResourceFixture(true).bytes),
  );
  expect(pe.manifest.root_format).toBe("pe");
});

it("locates a SEA resource past a distant DOS stub", async () => {
  const { bytes: image } = peResourceFixture(
    true,
    [
      {
        type: 10,
        name: "NODE_SEA_BLOB",
        language: 0,
        payload: buildNodeSeaBlob(populated),
      },
    ],
    65536,
    4,
    0x20080,
  );
  const path = await writeCarrier("distant-pe", image);
  const reader = closedAfterTest(new NodeSeaArtifactReader(path));
  const entries = await collectEntries(reader);
  expect(entries.map(({ path: member }) => member)).toContain("app/main.js");
});

it.each([false, true])(
  "scopes the large PE admission limit to SEA resources (PE32+: %s)",
  async (plus) => {
    for (const sea of [false, true]) {
      const bytes = peResourceFixture(plus, [
        {
          type: sea ? 10 : 11,
          name: "NODE_SEA_BLOB",
          language: 1033,
          payload: buildNodeSeaBlob(populated),
        },
        {
          type: 10,
          name: "OTHER_RESOURCE",
          language: 1033,
          payload: Buffer.from("other"),
        },
      ]).bytes;
      const path = await writeCarrier("large-pe", bytes);
      const handle = await open(path, "r+");
      try {
        if (!sea)
          await expect(
            locateNodeSea(artifactFileByteSource(handle, bytes.length)),
          ).resolves.toBeUndefined();
        await handle.truncate(MAX_INSPECT_PE_FILE_BYTES + 1);
        const located = locateNodeSea(
          artifactFileByteSource(handle, MAX_INSPECT_PE_FILE_BYTES + 1),
        );
        if (sea)
          await expect(located).rejects.toMatchObject({
            reason: "limit",
            message: expect.stringMatching(/PE.*512 MiB/iu),
          });
        else await expect(located).resolves.toBeUndefined();
      } finally {
        await handle.close();
      }
    }
  },
);

it("trusts the PT_NOTE blob over a stale SHT_NOTE entry", async () => {
  const bytes = nodeSeaElf({ ...populated, ownership: "both" });
  const noteOffsetField = 64 + 56 + 64 + 24;
  const noteOffset = bytes.readBigUInt64LE(noteOffsetField);
  bytes.writeBigUInt64LE(noteOffset + 20n, noteOffsetField);
  const inventory = await scanCanonicalArtifactInventory(
    await writeCarrier("stale-section-note", bytes),
  );
  expect(inventory.manifest.root_format).toBe("node-sea");
});

it.each(["section", "both"] as const)(
  "only trusts an independently readable SEA program note beside a reserved section count (%s)",
  async (ownership) => {
    const bytes = withElf64DirectSectionCount(
      nodeSeaElf({ ...populated, ownership }),
      0xff00,
    );
    const handle = closedAfterTest(
      await open(await writeCarrier("reserved-sections", bytes), "r"),
    );
    const location = await locateNodeSea(
      artifactFileByteSource(handle, bytes.length),
    );
    if (ownership === "section") expect(location).toBeUndefined();
    else expect(location).toMatchObject({ carrier: "elf" });
  },
);

it.each([
  ["section", "elf"],
  ["both", "node-sea"],
] as const)(
  "does not locate raw SEA bytes in compressed note storage (%s)",
  async (ownership, expected) => {
    const bytes = nodeSeaElf({ ...populated, ownership });
    const sectionOffset = Number(bytes.readBigUInt64LE(0x28)) + 64;
    bytes.writeBigUInt64LE(0x800n, sectionOffset + 8);
    const inventory = await scanCanonicalArtifactInventory(
      await writeCarrier("compressed-note-section", bytes),
    );
    expect(inventory.manifest.root_format).toBe(expected);
  },
);

it.each([0, 1])(
  "only accepts padding bytes after a SEA note (%i)",
  async (tail) => {
    const bytes = elfNoteFixture({
      notes: Buffer.concat([
        elfNote("NODE_SEA_BLOB", 0, buildNodeSeaBlob(populated)),
        Buffer.from([tail]),
      ]),
      ownership: "section",
      type: 2,
    });
    const inventory = scanCanonicalArtifactInventory(
      await writeCarrier("note-table-tail", bytes),
    );
    if (tail === 0)
      await expect(inventory).resolves.toMatchObject({
        manifest: { root_format: "node-sea" },
      });
    else
      await expect(inventory).rejects.toMatchObject({
        message: expect.stringContaining("trailing non-zero bytes"),
      });
  },
);

it("leaves a non-SEA PE with a cyclic resource tree to native classification", async () => {
  const fixture = peResourceFixture(true);
  fixture.bytes.writeUInt32LE(0x80000000, (fixture.entryOffsets[0] ?? 0) + 4);
  const path = await writeCarrier("cyclic-pe", fixture.bytes);
  const handle = await open(path, "r");
  try {
    await expect(
      locateNodeSea(artifactFileByteSource(handle, fixture.bytes.length)),
    ).resolves.toBeUndefined();
  } finally {
    await handle.close();
  }
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.manifest.root_format).not.toBe("node-sea");
});

it("isolates malformed located SEA blobs to outer native inventory while direct reader fails closed", async () => {
  const unknown = Buffer.alloc(9);
  unknown.writeUInt32LE(NODE_SEA_FIXTURE_MAGIC, 0);
  unknown.writeUInt32LE(1 << 5, 4);
  unknown[8] = 1;
  const trailing = Buffer.concat([buildNodeSeaBlob(), Buffer.from([1])]);
  const cases = [
    {
      name: "truncated",
      bytes: nodeSeaElf({ blob: Buffer.from([0x20, 0xda, 0x43]) }),
      outerFormat: "elf" as const,
      pattern: /Node SEA.*truncated/iu,
      reason: "truncated",
    },
    {
      name: "bad-magic",
      bytes: nodeSeaMachO({ blob: Buffer.alloc(16) }),
      outerFormat: "mach-o" as const,
      pattern: /magic.*not.*0x143da20/iu,
      reason: "malformed",
    },
    {
      name: "unknown-flags",
      bytes: nodeSeaPe({ blob: unknown }),
      outerFormat: "pe" as const,
      pattern: /flags.*unknown bits/iu,
      reason: "malformed",
    },
    {
      name: "trailing-bytes",
      bytes: nodeSeaElf({ blob: trailing }),
      outerFormat: "elf" as const,
      pattern: /trailing bytes/iu,
      reason: "malformed",
    },
  ];
  for (const item of cases) {
    const path = await writeCarrier(item.name, item.bytes);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe(item.outerFormat);
    expect(snapshot.manifest.root_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContainEqual(
      expect.stringMatching(/Node SEA recognition remains unknown/iu),
    );
    expect(snapshot.limitations).toContainEqual(
      expect.stringMatching(item.pattern),
    );
    const reader = closedAfterTest(new NodeSeaArtifactReader(path));
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: item.reason,
      message: expect.stringMatching(item.pattern),
    });
  }
});

it.each([
  ["elf", nodeSeaElf(populated)],
  ["pe", nodeSeaPe(populated)],
] as const)(
  "falls back to outer %s inventory with recognition limitation when SEA blob exceeds blob_bytes",
  async (outerFormat, bytes) => {
    const path = await writeCarrier(`sea-blob-limit-${outerFormat}`, bytes);
    const readerLimits = resolveArtifactReaderLimits({
      node_sea: { blob_bytes: 1 },
    });
    const snapshot = await scanCanonicalArtifactInventory(path, {
      readerLimits,
    });
    expect(snapshot.manifest.root_format).toBe(outerFormat);
    expect(snapshot.manifest.root_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContainEqual(
      expect.stringMatching(/Node SEA recognition remains unknown/iu),
    );
    const reader = closedAfterTest(
      new NodeSeaArtifactReader(path, undefined, readerLimits.node_sea),
    );
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.node_sea.blob_bytes",
        effective_value: 1,
      },
    });
  },
);

it("propagates I/O and cancellation failures from readNodeSeaBlob during root classification", async () => {
  const path = await writeCarrier("sea-read-failure", nodeSeaElf(populated));
  const ioError = Object.assign(new Error("injected SEA blob EIO"), {
    code: "EIO",
  });
  const spy = vi
    .spyOn(nodeSeaLocation, "readNodeSeaBlob")
    .mockRejectedValueOnce(ioError);
  try {
    await expect(scanCanonicalArtifactInventory(path)).rejects.toBe(ioError);
    const controller = new AbortController();
    const cancelReason = new Error("cancel SEA blob read");
    spy.mockImplementationOnce(async (source, location, signal, limits) => {
      controller.abort(cancelReason);
      return nodeSeaLocation.readNodeSeaBlob(source, location, signal, limits);
    });
    await expect(
      scanCanonicalArtifactInventory(path, { signal: controller.signal }),
    ).rejects.toMatchObject({
      reason: "cancelled",
      cause: cancelReason,
    });
  } finally {
    spy.mockRestore();
  }
});

it("fails closed when two different blobs are declared", async () => {
  await expect(
    scanCanonicalArtifactInventory(
      await writeCarrier(
        "dup-elf",
        nodeSeaElf({
          extraBlobs: [buildNodeSeaBlob({ main: "other\n" })],
        }),
      ),
    ),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringMatching(/Node SEA blob.*declared more than once/iu),
  });
  await expect(
    scanCanonicalArtifactInventory(
      await writeCarrier(
        "dup-macho",
        nodeSeaMachO({
          extraBlobs: [buildNodeSeaBlob({ codePath: "other.js", main: "x" })],
        }),
      ),
    ),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringMatching(/Node SEA blob.*declared more than once/iu),
  });
});

it("keeps one blob when the same bytes are declared twice", async () => {
  const blob = buildNodeSeaBlob({ main: script, codePath: "sea.js" });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "same",
      nodeSeaElf({ blob, extraBlobs: [blob], fuse: "set" }),
    ),
  );
  expect(snapshot.manifest.root_format).toBe("node-sea");
  expect(
    snapshot.occurrences.filter((row) => row.logical_path === "sea.js"),
  ).toHaveLength(1);
});

const repeatedNoteElf = (count: number, notes: Buffer): Buffer => {
  const noteOffset = 64 + count * 56;
  const bytes = Buffer.alloc(noteOffset + notes.length);
  bytes.writeUInt32LE(0x464c457f, 0);
  bytes[4] = 2;
  bytes[5] = 1;
  bytes[6] = 1;
  bytes.writeUInt16LE(3, 0x10);
  bytes.writeUInt16LE(62, 0x12);
  bytes.writeUInt32LE(1, 0x14);
  bytes.writeBigUInt64LE(64n, 0x20);
  bytes.writeUInt16LE(64, 0x34);
  bytes.writeUInt16LE(56, 0x36);
  bytes.writeUInt16LE(count, 0x38);
  bytes.writeUInt16LE(64, 0x3a);
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 56;
    bytes.writeUInt32LE(4, at);
    bytes.writeBigUInt64LE(BigInt(noteOffset), at + 8);
    bytes.writeBigUInt64LE(BigInt(notes.length), at + 32);
    bytes.writeBigUInt64LE(BigInt(notes.length), at + 40);
    bytes.writeBigUInt64LE(4n, at + 48);
  }
  notes.copy(bytes, noteOffset);
  return bytes;
};

it("reports limited SEA recognition rather than absence above the ELF header policy", async () => {
  const blob = buildNodeSeaBlob({ main: script, codePath: "sea.js" });
  const bytes = repeatedNoteElf(4097, elfNote("NODE_SEA_BLOB", 0, blob));
  for (let index = 1; index < 4097; index++)
    bytes.writeUInt32LE(0, 64 + index * 56);
  const path = await writeCarrier("sea-header-count", bytes);
  const handle = closedAfterTest(await open(path, "r"));
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length)),
  ).rejects.toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.node_sea.recognition_header_count",
      effective_value: 4096,
      required_value: 4097,
    },
  });
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length), undefined, {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      recognition_header_count: 4097,
    }),
  ).resolves.toMatchObject({ carrier: "elf", blobLength: blob.length });
});

it("recovers SEA recognition after raising Mach-O load-command admission", async () => {
  const bytes = nodeSeaMachO({ main: script, codePath: "sea.js" });
  const required = bytes.readUInt32LE(20);
  const handle = closedAfterTest(
    await open(await writeCarrier("sea-load-commands", bytes), "r"),
  );
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length), undefined, {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      recognition_load_command_bytes: required - 1,
    }),
  ).rejects.toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.node_sea.recognition_load_command_bytes",
      required_value: required,
    },
  });
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length), undefined, {
      ...DEFAULT_NODE_SEA_READER_LIMITS,
      recognition_load_command_bytes: required,
    }),
  ).resolves.toMatchObject({ carrier: "mach-o" });
});

it("reads repeated PT_NOTE declarations at most once per note the file holds", async () => {
  const empty = Buffer.alloc(4096);
  const unconfirmed = repeatedNoteElf(64, empty);
  const handle = await open(
    await writeCarrier("repeated-notes", unconfirmed),
    "r",
  );
  const read = vi.spyOn(handle, "read");
  try {
    await expect(
      locateNodeSea(artifactFileByteSource(handle, unconfirmed.length)),
    ).resolves.toBeUndefined();
    expect(read.mock.calls.length).toBeLessThanOrEqual(
      2 + 64 + Math.floor(unconfirmed.length / 12),
    );
  } finally {
    await handle.close();
  }
  const blob = buildNodeSeaBlob({ main: script, codePath: "sea.js" });
  const confirmed = repeatedNoteElf(
    64,
    Buffer.concat([elfNote("NODE_SEA_BLOB", 0, blob), empty]),
  );
  await expect(
    scanCanonicalArtifactInventory(
      await writeCarrier("repeated-sea-notes", confirmed),
    ),
  ).rejects.toMatchObject({
    reason: "malformed",
    message: expect.stringMatching(
      /ELF note tables.*more notes than the file holds/iu,
    ),
  });
});

it("extracts the main script and assets without executing them", async () => {
  const directory = await createTestTempDirectory("rea-node-sea-extract-");
  const path = join(directory, "sea.elf");
  await writeFile(path, nodeSeaElf(populated));
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const extracted = await extractArtifact({
    inputPath: path,
    inputFormat: "elf",
    outputRoot: join(directory, "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope,
  });
  expect(
    await readFile(join(extracted.output_root, "app/main.js"), "utf8"),
  ).toBe(script);
  expect(
    await readFile(join(extracted.output_root, "assets/message.txt"), "utf8"),
  ).toBe("hello");
  expect(
    Buffer.compare(
      await readFile(join(extracted.output_root, "__node_sea__/code-cache")),
      Buffer.from("cache"),
    ),
  ).toBe(0);
  const extractedInventory = await scanCanonicalArtifactInventory(
    extracted.output_root,
  );
  expect(extractedInventory.manifest.root_format).toBe("directory");
  expect(
    extractedInventory.occurrences.find(
      (row) => row.logical_path === "app/main.js",
    )?.artifact_format,
  ).toBe("javascript-bundle");
});

it("maps an unsafe module path and opaque asset keys without losing their sources", async () => {
  const path = await writeCarrier(
    "opaque-names",
    nodeSeaElf({
      codePath: "/absolute/main.js",
      mainCodeFormat: 1,
      main: "export const answer = 42;\n",
      assets: [
        { name: "", body: "empty" },
        { name: "__node_sea__/snapshot", body: "reserved" },
        { name: "a/café.txt", body: "composed" },
        { name: "a/cafe\u0301.txt", body: "decomposed" },
        { name: "tree", body: "parent" },
        { name: "tree/child", body: "child" },
        { name: "__node_sea__", body: "namespace" },
      ],
    }),
  );
  const graph = await scanCanonicalArtifactInventory(path);
  expect(
    graph.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: { kind: "node-sea", main_code_format: "module" },
  });
  const rows = graph.occurrences.filter(
    (row) => row.format_metadata?.kind === "node-sea-entry",
  );
  expect(
    rows
      .map((row) => [
        row.logical_path,
        row.format_metadata?.kind === "node-sea-entry"
          ? row.format_metadata.source_path
          : null,
      ])
      .sort(),
  ).toEqual(
    [
      ["__node_sea__/main.mjs", "/absolute/main.js"],
      ["__node_sea__/assets/0", ""],
      ["__node_sea__/assets/1", "__node_sea__/snapshot"],
      ["a/café.txt", "a/café.txt"],
      ["__node_sea__/assets/3", "a/cafe\u0301.txt"],
      ["tree", "tree"],
      ["__node_sea__/assets/5", "tree/child"],
      ["__node_sea__/assets/6", "__node_sea__"],
    ].sort(),
  );
  expect(rows.map((row) => row.source_path).sort()).toEqual(
    [
      "/absolute/main.js",
      "",
      "__node_sea__/snapshot",
      "a/café.txt",
      "a/cafe\u0301.txt",
      "tree",
      "tree/child",
      "__node_sea__",
    ].sort(),
  );
});

it("maps a script collision and later file-prefix asset collision", async () => {
  const graph = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "collisions",
      nodeSeaElf({
        codePath: "main.js",
        assets: [
          { name: "main.js", body: "same destination" },
          { name: "folder/item", body: "first" },
          { name: "folder", body: "later prefix" },
        ],
      }),
    ),
  );
  const rows = graph.occurrences.filter(
    (row) => row.format_metadata?.kind === "node-sea-entry",
  );
  expect(
    rows
      .map((row) => [
        row.logical_path,
        row.format_metadata?.kind === "node-sea-entry"
          ? row.format_metadata.source_path
          : null,
      ])
      .sort(),
  ).toEqual(
    [
      ["main.js", "main.js"],
      ["__node_sea__/assets/0", "main.js"],
      ["folder/item", "folder/item"],
      ["__node_sea__/assets/2", "folder"],
    ].sort(),
  );
});

it("retains source asset spelling separately from normalized graph paths", async () => {
  const path = await writeCarrier(
    "source-path",
    nodeSeaElf({ assets: [{ name: "data/cafe\u0301.txt", body: "asset" }] }),
  );
  const graph = await scanCanonicalArtifactInventory(path);
  expect(
    graph.occurrences.find((row) => row.logical_path === "data/café.txt")
      ?.format_metadata,
  ).toMatchObject({ role: "asset", source_path: "data/cafe\u0301.txt" });
});

it("leaves Mach-O carriers with unreadable command framing unrecognized", async () => {
  for (const littleEndian of [true, false]) {
    const bytes = nodeSeaMachO({ littleEndian });
    if (littleEndian) bytes.writeUInt32LE(bytes.length, 20);
    else bytes.writeUInt32BE(bytes.length, 20);
    const handle = await open(
      await writeCarrier("command-framing", bytes),
      "r",
    );
    try {
      expect(
        await locateNodeSea(artifactFileByteSource(handle, bytes.length)),
      ).toBeUndefined();
    } finally {
      await handle.close();
    }
  }
});

it("rejects missing Mach-O load commands after a confirmed SEA section", async () => {
  const bytes = nodeSeaMachO();
  bytes.writeUInt32LE(2, 16);
  const path = await writeCarrier("commands", bytes);
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.manifest.root_format).toBe("unknown");
  const handle = closedAfterTest(await open(path, "r"));
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length)),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      offset: 184,
      field: "load_command",
      extent: { availableBytes: 0, requiredBytes: 8 },
    },
    message: expect.stringMatching(/Mach-O.*load commands.*truncated/iu),
  });
});

it("bounds a missing SEA load command header to the universal slice's command table", async () => {
  const bytes = nodeSeaUniversal();
  const base = bytes.readUInt32BE(16);
  bytes.writeUInt32LE(2, base + 16);
  bytes.writeUInt32LE(156, base + 20);
  const handle = closedAfterTest(
    await open(await writeCarrier("partial-command", bytes), "r"),
  );
  await expect(
    locateNodeSea(artifactFileByteSource(handle, bytes.length)),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      field: "load_command",
      offset: base + 184,
      extent: { availableBytes: 4, requiredBytes: 8 },
    },
  });
});

it.each([1, 2])(
  "reports inconsistent Mach-O framing after a SEA section as malformed (%i commands)",
  async (count) => {
    const bytes = nodeSeaMachO();
    bytes.writeUInt32LE(count, 16);
    bytes.writeUInt32LE(160, 20);
    bytes.writeUInt32LE(0, 188);
    const handle = closedAfterTest(
      await open(await writeCarrier("bad-command", bytes), "r"),
    );
    await expect(
      locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining(
        count === 1 ? "sizeofcmds" : "invalid cmdsize 0",
      ),
    });
  },
);

it("rejects forged entries and changed carrier identity, then closes idempotently", async () => {
  const path = await writeCarrier("identity", nodeSeaElf());
  const reader = new NodeSeaArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const entry = entries[0];
    if (entry === undefined) throw new Error("Missing main script");
    expect(reader.formatMetadata()).toMatchObject({ kind: "node-sea" });
    await expect(
      reader.open({ ...entry, byteOffset: 0 }),
    ).rejects.toMatchObject({ reason: "integrity" });
    await writeFile(path, nodeSeaElf({ main: "changed bytes" }));
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
  expect(reader.formatMetadata()).toBeUndefined();
  await reader.close();
});

it("withholds SEA metadata and coverage if the carrier changes before publication", async () => {
  const image = nodeSeaElf(populated);
  const path = await writeCarrier("changed-before-publication", image);
  class ChangedCarrier extends NodeSeaArtifactReader {
    protected override async prepareEntries(signal?: AbortSignal) {
      const prepared = await super.prepareEntries(signal);
      await writeFile(path, Buffer.concat([image, Buffer.from([0])]));
      return prepared;
    }
  }
  const reader = closedAfterTest(new ChangedCarrier(path));
  let covered = false;
  await expect(
    reader
      .entries(undefined, {
        onCoverage: () => {
          covered = true;
        },
      })
      [Symbol.asyncIterator]()
      .next(),
  ).rejects.toMatchObject({ reason: "integrity" });
  expect(covered).toBe(false);
  expect(reader.formatMetadata()).toBeUndefined();
});

it.each([8, 1024 * 1024])(
  "retires an unread %i-byte member through the shared reader factory",
  async (size) => {
    const path = await writeCarrier(
      "close",
      nodeSeaElf({ main: Buffer.alloc(size, 65) }),
    );
    const created = createReader(path, "node-sea", {});
    if (created === undefined) throw new Error("Missing Node SEA reader");
    const reader = closedAfterTest(created);
    const entries = await collectEntries(reader);
    const entry = entries[0];
    if (entry === undefined) throw new Error("Missing main script");
    const stream = await reader.open(entry);
    const produced = size === 8 ? once(stream, "finish") : undefined;
    await once(stream, "readable");
    if (produced !== undefined) await produced;
    expect(stream.destroyed).toBe(false);
    await reader.close();
    expect(stream.destroyed).toBe(true);
    expect(stream.closed).toBe(true);
    await expect(buffer(stream)).rejects.toMatchObject({
      reason: "unavailable",
    });
    await reader.close();
  },
);

it("honors cancellation before admitting a carrier", async () => {
  const path = await writeCarrier("cancel", nodeSeaElf());
  const reader = closedAfterTest(new NodeSeaArtifactReader(path));
  const controller = new AbortController();
  controller.abort("test cancellation");
  await expect(
    reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
  ).rejects.toMatchObject({ reason: "cancelled" });
});

it.each(["cancel", "close"] as const)(
  "settles preparation when the caller requests %s during inventory construction",
  async (action) => {
    const path = await writeCarrier(
      "large-table",
      nodeSeaElf({
        assets: [
          ...Array.from({ length: 1024 }, (_, index) => ({
            name: `asset-${String(index)}`,
            body: "",
          })),
          { name: "../unsafe", body: "" },
        ],
      }),
    );
    const reader = new NodeSeaArtifactReader(path);
    const controller = new AbortController();
    const reason = { stage: "building inventory" };
    let completion: Promise<void> | undefined;
    const normalize = artifactPaths.normalizeArtifactPath;
    const observer = vi
      .spyOn(artifactPaths, "normalizeArtifactPath")
      .mockImplementation((name) => {
        if (name === "asset-10")
          setImmediate(() => {
            if (action === "cancel") controller.abort(reason);
            else completion = reader.close();
          });
        return normalize(name);
      });
    try {
      await expect(
        reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject(
        action === "cancel"
          ? { reason: "cancelled", cause: reason }
          : { reason: "unavailable" },
      );
      await completion;
      await reader.close();
      await expect(
        reader.entries()[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      observer.mockRestore();
      await reader.close();
    }
  },
);

it.each(["__TEXT", "NODE_SEA"])(
  "keeps an incomplete %s segment unrecognized before SEA admission",
  async (name) => {
    const bytes = Buffer.alloc(32 + 24);
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(0x0100000c, 4);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(24, 20);
    bytes.writeUInt32LE(0x19, 32);
    bytes.writeUInt32LE(24, 36);
    bytes.write(name, 40, "latin1");
    const handle = closedAfterTest(
      await open(await writeCarrier("incomplete-segment", bytes), "r"),
    );
    expect(
      await locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).toBeUndefined();
  },
);

it("leaves a SEA section in a misaligned Mach-O command unrecognized", async () => {
  const original = nodeSeaMachO();
  const commandSize = original.readUInt32LE(20);
  const payloadAt = 32 + commandSize;
  const bytes = Buffer.concat([
    original.subarray(0, payloadAt),
    Buffer.alloc(1),
    original.subarray(payloadAt),
  ]);
  bytes.writeUInt32LE(commandSize + 1, 20);
  bytes.writeUInt32LE(commandSize + 1, 32 + 4);
  bytes.writeBigUInt64LE(BigInt(payloadAt + 1), 32 + 40);
  bytes.writeUInt32LE(payloadAt + 1, 32 + 72 + 48);
  const handle = closedAfterTest(
    await open(await writeCarrier("unaligned-command", bytes), "r"),
  );
  expect(
    await locateNodeSea(artifactFileByteSource(handle, bytes.length)),
  ).toBeUndefined();
});

it.each([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe])(
  "does not admit four-byte thin magic %i as Mach-O or a SEA carrier",
  async (magic) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(magic);
    const path = await writeCarrier("thin-prefix", bytes);
    const inventory = await scanCanonicalArtifactInventory(path);
    expect(inventory.manifest.root_format).toBe("unknown");
    const handle = closedAfterTest(await open(path, "r"));
    expect(
      await locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).toBeUndefined();
  },
);

it("confirms SEA naming before rejecting an unrelated cyclic PE resource branch", async () => {
  const fixture = peResourceFixture(true, [
    { type: 3, name: 1, language: 1033, payload: Buffer.from("other") },
    {
      type: 10,
      name: "NODE_SEA_BLOB",
      language: 1033,
      payload: buildNodeSeaBlob(populated),
    },
  ]);
  const other = fixture.entryOffsets.find(
    (at) => fixture.bytes.readUInt32LE(at) === 3,
  );
  if (other === undefined) throw new Error("Expected unrelated resource type");
  fixture.bytes.writeUInt32LE(0x80000000, other + 4);
  const handle = closedAfterTest(
    await open(
      await writeCarrier("sea-with-unrelated-cycle", fixture.bytes),
      "r",
    ),
  );
  await expect(
    locateNodeSea(artifactFileByteSource(handle, fixture.bytes.length)),
  ).rejects.toMatchObject({ reason: "malformed" });
});

it.each(["valid replacement", "malformed blob"] as const)(
  "rejects post-classification carrier mutation before publishing Node SEA facts: %s",
  async (mode) => {
    const blob = buildNodeSeaBlob(populated);
    const original = nodeSeaElf({ blob, fuse: "set" });
    const changed =
      mode === "valid replacement"
        ? buildNodeSeaBlob({ ...populated, main: script.toUpperCase() })
        : Buffer.from(blob);
    if (mode === "malformed blob") changed[0] = (changed[0] ?? 0) ^ 0xff;
    const replacement = nodeSeaElf({ blob: changed, fuse: "set" });
    expect(replacement.length).toBe(original.length);
    const path = await writeCarrier("classification-mutation", original);
    let created: NodeSeaArtifactReader | undefined;
    await expect(
      scanCanonicalArtifactInventory(path, {}, (...args) => {
        expect(args[1]).toBe("node-sea");
        writeFileSync(args[0], replacement);
        const reader = createReader(...args);
        if (reader instanceof NodeSeaArtifactReader) created = reader;
        return reader;
      }),
    ).rejects.toMatchObject({ reason: "integrity" });
    expect(created).toBeInstanceOf(NodeSeaArtifactReader);
    expect(created?.formatMetadata()).toBeUndefined();
  },
);

it("allows an uncancelled inventory sharing a SEA preparation cancelled during the fuse scan", async () => {
  const path = await writeCarrier("cancel-retry", nodeSeaElf(populated));
  const reader = new NodeSeaArtifactReader(path);
  const controller = new AbortController();
  const reason = { stop: "first inventory" };
  let stopped = false;
  let other: Promise<IteratorResult<unknown>> | undefined;
  const spy = interceptFileHandles("read", async ({ args, run }) => {
    const result = await run(...args);
    const [destination] = args;
    if (
      !stopped &&
      Buffer.isBuffer(destination) &&
      destination.length > 64 * 1024
    ) {
      stopped = true;
      other = (async () => {
        const iterator = reader.entries()[Symbol.asyncIterator]();
        try {
          return await iterator.next();
        } finally {
          await iterator.return?.();
        }
      })();
      controller.abort(reason);
    }
    return result;
  });
  try {
    await expect(
      reader.entries(controller.signal)[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(stopped).toBe(true);
    await expect(other).resolves.toMatchObject({ done: false });
  } finally {
    spy.mockRestore();
    await reader.close();
  }
});

it.each([
  {
    field: "assets",
    count: 100_001n,
    blob: buildNodeSeaBlob({ assets: [{ name: "a", body: "" }] }),
  },
  {
    field: "exec argv",
    count: 4097n,
    blob: buildNodeSeaBlob({ execArgv: ["a"] }),
  },
])(
  "reports a truncated $field table as malformed through the reader",
  async ({ count, blob }) => {
    const declared = Buffer.alloc(8);
    declared.writeBigUInt64LE(count);
    const tableOffset = buildNodeSeaBlob().length;
    const truncated = Buffer.concat([blob.subarray(0, tableOffset), declared]);
    const path = await writeCarrier(
      "truncated-sea",
      nodeSeaElf({ blob: truncated, fuse: "set" }),
    );
    const reader = closedAfterTest(new NodeSeaArtifactReader(path));
    await expect(async () => {
      for await (const _entry of reader.entries()) {
        /* consume */
      }
    }).rejects.toMatchObject({ reason: "truncated" });
  },
);

it.each([
  ["program", 4, 31, "elf_note_descriptor", 28, 3, 9],
  ["section", 8, 32, "elf_note_descriptor", 32, 0, 9],
  ["section", 4, 27, "elf_note", 0, 27, 37],
] as const)(
  "bounds the SEA descriptor to a %s note with %i-byte alignment cut at byte %i",
  async (
    ownership,
    alignment,
    cut,
    field,
    relative,
    availableBytes,
    requiredBytes,
  ) => {
    const prior = elfNote("vendor", 1, Buffer.of(1), true, alignment);
    const note = elfNote("NODE_SEA_BLOB", 0, Buffer.alloc(9), true, alignment);
    const notes = Buffer.concat([prior, note.subarray(0, cut)]);
    const image = elfNoteFixture({ notes, ownership, alignment, type: 2 });
    const start = image.indexOf(notes) + prior.length;
    const bytes = Buffer.concat([image, Buffer.alloc(64)]);
    const handle = closedAfterTest(
      await open(await writeCarrier("short-sea-note", bytes), "r"),
    );
    await expect(
      locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "node-sea",
        field,
        offset: start + relative,
        extent: { availableBytes, requiredBytes },
      },
    });
  },
);

it.each(["32-bit", "big-endian", "universal"] as const)(
  "bounds a %s SEA section table to its segment command",
  async (variant) => {
    const wide = variant !== "32-bit";
    const bytes =
      variant === "universal"
        ? nodeSeaUniversal(populated)
        : nodeSeaMachO({
            ...populated,
            bits: wide ? 64 : 32,
            littleEndian: variant !== "big-endian",
          });
    const base = variant === "universal" ? bytes.readUInt32BE(16) : 0;
    const segment = base + (wide ? 32 : 28);
    const countAt = segment + (wide ? 64 : 48);
    if (variant === "big-endian") bytes.writeUInt32BE(2, countAt);
    else bytes.writeUInt32LE(2, countAt);
    const width = wide ? 80 : 68;
    const handle = closedAfterTest(
      await open(await writeCarrier("short-section-table", bytes), "r"),
    );
    await expect(
      locateNodeSea(artifactFileByteSource(handle, bytes.length)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "node-sea",
        field: "section_table",
        offset: segment + (wide ? 72 : 56),
        extent: { availableBytes: width, requiredBytes: 2 * width },
      },
    });
  },
);

it("yields to externally delivered cancellation while scanning in-memory ELF notes", async () => {
  const bytes = elfNoteFixture({
    notes: Buffer.alloc(200_000 * 12),
    ownership: "program",
    type: 2,
  });
  const controller = new AbortController();
  const reason = { source: "external-abort" };
  setImmediate(() => {
    controller.abort(reason);
  });
  await expect(
    locateNodeSea(bufferByteSource(bytes), controller.signal),
  ).rejects.toMatchObject({
    reason: "cancelled",
    cause: reason,
  });
});
