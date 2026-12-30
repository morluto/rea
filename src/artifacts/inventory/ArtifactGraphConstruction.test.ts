import { describe, expect, it } from "vitest";
import { javaClassFile } from "../../../tests/fixtures/javaClassFile.js";
import { MAX_JVM_CLASS_IDENTITY_BYTES } from "../../domain/java/jvmClassFile.js";

import {
  CPU,
  arArchive,
  fatImage,
  fatSliceRange,
  machoImage,
} from "../apple/MachoImage.fixture.js";
import {
  createArtifactEdges,
  classifyArtifactContent,
  createOccurrence,
  indexNonRootParentArtifacts,
  indexSourceMapTargets,
  materializeDirectoryNodes,
  resolveOccurrenceParents,
  rekeyOccurrences,
} from "./ArtifactGraphConstruction.js";
import { inventoryCoverage } from "./reader.js";
import {
  ARTIFACT_CLASSIFICATION_PREFIX_BYTES,
  createArtifactClassificationProbe,
} from "../ArtifactClassificationProbe.js";
import { amigaObjectFile } from "../../domain/amigaHunk.fixture.js";
import { prefetchFixture } from "../windows/Prefetch.fixture.js";
import { ArtifactReaderFailure } from "../../resources/ArtifactReader.js";
import { translateArtifactFailure } from "../../resources/index.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { artifactIdForContent } from "../../domain/artifactIdentity.js";
import type { ArtifactNode } from "../../domain/artifactGraph.js";
import { digestCanonicalValue } from "../../domain/canonicalDigest.js";
import {
  dosMzWithHeaderPadding,
  pe,
} from "../../domain/binaryTarget.fixture.js";
import { parseExecutableHeader } from "../../domain/binaryTarget.js";
import {
  minimalElfImage,
  minimalMachoImage,
} from "../../../tests/fixtures/nativeHeaders.js";
import type { ArtifactEntry } from "../../resources/ArtifactReader.js";
import { dfuseFile } from "../../domain/firmware/dfuse.fixture.js";
import { buildIso9660Image } from "../../domain/iso9660/iso9660.fixture.js";
import {
  RP2040_FAMILY,
  patternBytes,
  uf2File,
  uf2Image,
} from "../../domain/firmware/uf2.fixture.js";

import { classifyArtifactBytesAtPath } from "../../../tests/fixtures/artifactClassification.js";
import { asarHeaderBytes } from "../../../tests/fixtures/asarHeader.js";
import {
  ESP32C3_APP_SEGMENTS,
  esp8266Image,
  espImage,
} from "../../../tests/fixtures/espImage.js";
import { devicetreeFixture } from "../../domain/firmware/devicetree.fixture.js";
import { fitFixture } from "../fit/FitImage.fixture.js";
import { twoVolumeUbiImage } from "../../domain/firmware/ubiImage.fixture.js";
import { sampleAndroidVbmeta } from "../../domain/firmware/androidVbmeta.fixture.js";

type Classification = ReturnType<typeof classifyArtifactBytesAtPath>;
const classification = (
  kind: Classification["kind"],
  format: Classification["format"],
): Classification => ({ kind, format });

it("retains an Amiga unit name that passes the classification prefix", () => {
  const bytes = amigaObjectFile([
    {
      name: "a".repeat(ARTIFACT_CLASSIFICATION_PREFIX_BYTES),
      hunks: [{ type: "code", bytes: Buffer.from([0x4e, 0x75, 0x00, 0x00]) }],
    },
  ]);
  const probe = createArtifactClassificationProbe();
  probe.write(bytes);
  const evidence = probe.finish(bytes.length);
  expect(evidence.prefix.length).toBeGreaterThan(
    ARTIFACT_CLASSIFICATION_PREFIX_BYTES,
  );
  expect(classifyArtifactContent("obj.o", evidence, bytes.length).format).toBe(
    "amiga-hunk",
  );
});

it.each([
  ["data.bin", "resource", "file"],
  ["empty.asar", "resource", "file"],
  ["empty.map", "source-map", "source-map"],
  ["empty.js", "javascript", "javascript-bundle"],
  ["empty.plist", "plist", "plist"],
] as const)(
  "keeps the path role when %s contains no bytes",
  (path, kind, format) => {
    const evidence = createArtifactClassificationProbe().finish(0);
    expect(classifyArtifactContent(path, evidence, 0)).toEqual({
      kind,
      format,
      contentFormat: "file",
      contentArchitecture: null,
    });
  },
);

it("joins only observed PE signature bytes across stream chunks", () => {
  const bytes = pe(0x8664, 8190);
  const probe = createArtifactClassificationProbe();
  probe.write(bytes.subarray(0, 8191));
  probe.write(bytes.subarray(8191, 8192));
  const partial = probe.finish(bytes.length);
  expect(partial.mzWindowsHeaderSignature).toEqual({
    offset: 8190,
    bytes: Buffer.from("PE"),
  });
  expect(
    classifyArtifactContent("native.exe", partial, bytes.length).format,
  ).toBe("unknown");
  probe.write(bytes.subarray(8192));
  const complete = probe.finish(bytes.length);
  expect(complete.mzWindowsHeaderSignature).toEqual({
    offset: 8190,
    bytes: Buffer.from([0x50, 0x45, 0, 0]),
  });
  expect(
    classifyArtifactContent("native.exe", complete, bytes.length).format,
  ).toBe("pe");
});

it("retains a PE record whose optional header crosses the retained prefix", () => {
  const bytes = pe(0x8664, 8_000);
  const probe = createArtifactClassificationProbe();
  probe.write(bytes.subarray(0, 8_192));
  const partial = probe.finish(bytes.length);
  expect(
    classifyArtifactContent("native.exe", partial, bytes.length).format,
  ).toBe("unknown");
  probe.write(bytes.subarray(8_192));
  const complete = probe.finish(bytes.length);
  expect(
    classifyArtifactContent("native.exe", complete, bytes.length).format,
  ).toBe("pe");
});

it("keeps PE format when target admission cannot identify the architecture", () => {
  const bytes = pe(0xffff);
  const probe = createArtifactClassificationProbe();
  probe.write(bytes);
  expect(
    classifyArtifactContent(
      "native.exe",
      probe.finish(bytes.length),
      bytes.length,
    ),
  ).toMatchObject({
    contentFormat: "pe",
    contentArchitecture: null,
  });
});

it("classifies original DOS header padding as an executable", () => {
  const bytes = dosMzWithHeaderPadding();
  expect(classifyArtifactBytesAtPath("legacy.exe", bytes)).toEqual(
    classification("executable", "dos-mz"),
  );
});

describe("native header admission", () => {
  const corruptCommands = () => {
    // #6154: a valid header whose first command is cmd=cmdsize=0xffffffff.
    const bytes = minimalMachoImage(64);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(32, 20);
    bytes.writeUInt32LE(0xffffffff, 32);
    bytes.writeUInt32LE(0xffffffff, 36);
    return bytes;
  };
  it.each([
    { name: "ELF magic alone", bytes: Buffer.from("7f454c46", "hex") },
    {
      name: "ELF magic in a header-sized stub",
      bytes: Buffer.concat([Buffer.from("7f454c46", "hex"), Buffer.alloc(60)]),
    },
    { name: "Mach-O magic alone", bytes: Buffer.from("cffaedfe", "hex") },
    { name: "Mach-O with corrupt load commands", bytes: corruptCommands() },
  ])("refuses $name as target resolution does", ({ bytes }) => {
    expect(parseExecutableHeader(bytes, "arm64").ok).toBe(false);
    expect(classifyArtifactBytesAtPath("program", bytes)).toEqual(
      classification("unknown", "unknown"),
    );
  });

  it.each([
    { format: "elf", bytes: minimalElfImage() },
    { format: "mach-o", bytes: minimalMachoImage() },
  ])("admits a decodable $format header", ({ format, bytes }) => {
    expect(parseExecutableHeader(bytes, "arm64")).toMatchObject({
      ok: true,
      value: { format },
    });
    expect(classifyArtifactBytesAtPath("program", bytes)).toEqual({
      kind: "executable",
      format,
    });
  });
});

it("projects the parsed ASAR header size when admission rejects an archive", () => {
  const bytes = asarHeaderBytes("{}", { padding: Buffer.alloc(8, 0x20) });
  const headerBytes = bytes.readUInt32LE(4);
  const probe = createArtifactClassificationProbe({
    maximumBytes: headerBytes - 1,
    source: "setting",
  });
  probe.write(bytes);
  const evidence = probe.finish(bytes.length);
  expect(evidence.asarHeader).toMatchObject({
    state: "limit",
    extents: { headerBytes },
  });

  let failure: unknown;
  try {
    classifyArtifactContent("app.asar", evidence, bytes.length);
  } catch (cause) {
    failure = cause;
  }
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  if (!(failure instanceof ArtifactReaderFailure))
    throw new Error("ASAR admission failure was not classified");

  const projected = projectAnalysisError(
    translateArtifactFailure("inspect_artifact", "/selected/artifact", failure),
  );
  expect(projected.details?.limit).toMatchObject({
    required_value: headerBytes,
  });
});

const entry = (path: string, kind: ArtifactEntry["kind"]): ArtifactEntry => ({
  path,
  kind,
  declaredSize: null,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [],
  adapterKey: path,
});

it.each([false, true])(
  "preserves ASAR file storage (unpacked=%s)",
  (unpacked) => {
    const occurrence = createOccurrence(
      { ...entry("main.js", "file"), unpacked },
      "main.js",
      null,
      { sourceFormat: "asar" },
    );
    expect(occurrence.unpacked).toBe(unpacked);
  },
);

it.each(["directory", "symlink"] as const)(
  "preserves positive ASAR declarations for %s entries",
  (kind) => {
    for (const unpacked of [false, true]) {
      const occurrence = createOccurrence(
        { ...entry("member", kind), unpacked },
        "member",
        null,
        { sourceFormat: "asar" },
      );
      if (unpacked) expect(occurrence.unpacked).toBe(true);
      else expect(occurrence).not.toHaveProperty("unpacked");
    }
  },
);

it.each(["directory", "zip", "node-sea", "deno-standalone"] as const)(
  "omits false storage declarations for %s readers",
  (sourceFormat) => {
    const occurrence = createOccurrence(
      entry("main.js", "file"),
      "main.js",
      null,
      {
        sourceFormat,
      },
    );
    expect(occurrence).not.toHaveProperty("unpacked");
  },
);

it("preserves a positive storage declaration without reader format", () => {
  const occurrence = createOccurrence(
    { ...entry("main.js", "file"), unpacked: true },
    "main.js",
    null,
  );
  expect(occurrence.unpacked).toBe(true);
});

it("finalizes duplicate and forward parent references by their scan identities", () => {
  const rootId = artifactIdForContent("a".repeat(64));
  const parent = createOccurrence(entry("dir", "directory"), "dir", null);
  const filePath = "dir/file";
  const duplicate = (ordinal: number, parentId: string) =>
    createOccurrence(entry(filePath, "file"), filePath, parentId, {
      duplicateOrdinal: ordinal,
    });
  const first = duplicate(0, parent.occurrence_id);
  const second = duplicate(1, parent.occurrence_id);
  const unresolved = createOccurrence(
    entry("other", "file"),
    "other",
    "unavailable-parent",
  );

  rekeyOccurrences(rootId, [first, second, parent, unresolved]);

  expect(first.parent_occurrence_id).toBe(parent.occurrence_id);
  expect(second.parent_occurrence_id).toBe(parent.occurrence_id);
  expect(unresolved.parent_occurrence_id).toBe("unavailable-parent");
  expect(first.occurrence_id).toBe(
    "occ_9783c192e3d446d344413189fe51143c64b9e021c213ea1901ec458b02e7f978",
  );
  expect(second.occurrence_id).toBe(
    "occ_10660f980aeb94ea266b181dfa8e6a31cae11bf684c3a7e1756d2b4e12baef02",
  );
});

describe("occurrence parent ownership", () => {
  it("selects the nearest unique nested parent", () => {
    const outer = createOccurrence(entry("a", "directory"), "a", null);
    const inner = createOccurrence(entry("a/b", "directory"), "a/b", null);
    const file = createOccurrence(entry("a/b/file", "file"), "a/b/file", null);
    const occurrences = [outer, inner, file];

    resolveOccurrenceParents(occurrences, new Set());

    expect(file.parent_occurrence_id).toBe(inner.occurrence_id);
  });

  it("uses an expanded container among repeated paths and preserves metadata bindings", () => {
    const path = "app.asar";
    const unexpanded = createOccurrence(entry(path, "file"), path, null);
    const expanded = createOccurrence(entry(path, "file"), path, null, {
      duplicateOrdinal: 1,
    });
    const fact = createOccurrence(
      entry(path, "metadata"),
      path,
      expanded.occurrence_id,
      { duplicateOrdinal: 2 },
    );
    const childPath = "app.asar/main.js";
    const child = createOccurrence(entry(childPath, "file"), childPath, null);

    const occurrences = [unexpanded, expanded, fact, child];
    const resolution = resolveOccurrenceParents(
      occurrences,
      new Set([expanded.occurrence_id, fact.occurrence_id]),
    );

    expect(child.parent_occurrence_id).toBe(expanded.occurrence_id);
    expect(fact.parent_occurrence_id).toBe(expanded.occurrence_id);
    expect(resolution.unknownParentOccurrences.size).toBe(0);
    expect(resolution.limitations).toEqual([]);
  });

  it("leaves a child unparented when duplicate directories make ownership ambiguous", () => {
    const first = createOccurrence(entry("a", "directory"), "a", null, {
      duplicateOrdinal: 0,
    });
    const second = createOccurrence(entry("a", "directory"), "a", null, {
      duplicateOrdinal: 1,
    });
    const file = createOccurrence(entry("a/file", "file"), "a/file", null);
    const occurrences = [first, second, file];

    const resolution = resolveOccurrenceParents(occurrences, new Set());

    expect(file.parent_occurrence_id).toBeNull();
    expect(resolution.unknownParentOccurrences.has(file)).toBe(true);
    expect(resolution.limitations).toContain(
      'The parent occurrence for "a/file" is unknown because multiple observed directory or container occurrences share "a".',
    );
    expect([first, second].map(({ hash_status }) => hash_status)).toEqual([
      "unavailable",
      "unavailable",
    ]);
  });
});

it("materializes nested directory identities from deepest to shallowest", () => {
  const outer = createOccurrence(entry("outer", "directory"), "outer", null);
  const inner = createOccurrence(
    entry("outer/inner", "directory"),
    "outer/inner",
    outer.occurrence_id,
  );
  const file = createOccurrence(
    entry("outer/inner/content", "file"),
    "outer/inner/content",
    inner.occurrence_id,
  );
  file.artifact_id = artifactIdForContent("a".repeat(64));
  const nodes = new Map<string, ArtifactNode>();

  materializeDirectoryNodes([outer, inner, file], nodes);

  expect(inner.hash_status).toBe("verified");
  expect(outer.hash_status).toBe("verified");
  expect(inner.artifact_id).not.toBeNull();
  expect(outer.artifact_id).not.toBeNull();
  expect(nodes.get(inner.artifact_id!)?.sha256).toBe(
    digestCanonicalValue({
      kind: "directory",
      children: [
        { name: "content", artifact_id: file.artifact_id, entry_kind: "file" },
      ],
    }),
  );
  expect(nodes.get(outer.artifact_id!)?.sha256).toBe(
    digestCanonicalValue({
      kind: "directory",
      children: [
        {
          name: "inner",
          artifact_id: inner.artifact_id,
          entry_kind: "directory",
        },
      ],
    }),
  );
});

describe("source-map artifact relationships", () => {
  const contentId = (digit: string): string =>
    artifactIdForContent(digit.repeat(64));

  it.each([
    ["missing target", [] as string[], "contains"],
    ["unread target", ["unread"] as string[], "contains"],
    ["unique identified target", ["identified"] as string[], "maps-source"],
    ["duplicate targets", ["identified", "identified"] as string[], "contains"],
  ] as const)(
    "uses a truthful edge for a %s",
    (_label, targetIdentities, relation) => {
      const directory = createOccurrence(
        entry("app", "directory"),
        "app",
        null,
      );
      directory.artifact_id = contentId("1");
      const targets = targetIdentities.map((identity, index) => {
        const target = createOccurrence(
          entry("app/main.js", "file"),
          "app/main.js",
          directory.occurrence_id,
          { duplicateOrdinal: index },
        );
        target.artifact_id = identity === "unread" ? null : contentId("2");
        return target;
      });
      const sourceMap = createOccurrence(
        entry("app/main.js.map", "file"),
        "app/main.js.map",
        directory.occurrence_id,
      );
      sourceMap.artifact_id = contentId("3");
      const metadata = createOccurrence(
        entry("app/main.js", "metadata"),
        "app/main.js",
        directory.occurrence_id,
      );
      metadata.artifact_id = contentId("5");

      const occurrences = [directory, sourceMap, metadata, ...targets];
      expect(indexSourceMapTargets(occurrences)).toEqual(
        new Map([["app/main.js", targets]]),
      );
      const result = createArtifactEdges(
        contentId("4"),
        occurrences,
        indexNonRootParentArtifacts(occurrences),
        "complete",
      );
      const edge = result.edges.find(
        ({ occurrence_id }) => occurrence_id === sourceMap.occurrence_id,
      );

      expect(edge).toMatchObject({
        relation,
        parent_artifact_id:
          relation === "maps-source" ? contentId("2") : contentId("1"),
        occurrence_id: sourceMap.occurrence_id,
      });
      expect(result.limitations.length > 0).toBe(
        (targetIdentities.length === 1 && targetIdentities[0] === "unread") ||
          targetIdentities.length > 1,
      );
    },
  );

  it("keeps a directory named like a source map contained by its parent", () => {
    const archive = createOccurrence(entry("app", "directory"), "app", null);
    archive.artifact_id = contentId("1");
    const script = createOccurrence(
      entry("app/main.js", "file"),
      "app/main.js",
      archive.occurrence_id,
    );
    script.artifact_id = contentId("2");
    const directory = createOccurrence(
      entry("app/main.js.map", "directory"),
      "app/main.js.map",
      archive.occurrence_id,
    );
    directory.artifact_id = contentId("3");

    const occurrences = [archive, script, directory];
    const { edges, limitations } = createArtifactEdges(
      contentId("4"),
      occurrences,
      indexNonRootParentArtifacts(occurrences),
      "complete",
    );

    expect(directory).toMatchObject({
      artifact_kind: "container",
      artifact_format: "directory",
    });
    expect(
      edges.find(
        ({ occurrence_id }) => occurrence_id === directory.occurrence_id,
      ),
    ).toMatchObject({
      relation: "contains",
      parent_artifact_id: contentId("1"),
    });
    expect(limitations).toEqual([]);
  });
});

it("indexes only referenced non-root parents after occurrence identities are fixed", () => {
  const root = createOccurrence(entry(".", "file"), ".", null);
  const parent = createOccurrence(
    entry("folder", "directory"),
    "folder",
    root.occurrence_id,
  );
  parent.artifact_id = artifactIdForContent("1".repeat(64));
  const unread = createOccurrence(
    entry("folder/unread", "directory"),
    "folder/unread",
    parent.occurrence_id,
  );
  const path = "folder/unread/file";
  const child = createOccurrence(
    entry(path, "file"),
    path,
    unread.occurrence_id,
  );
  const sibling = createOccurrence(
    entry("top", "file"),
    "top",
    root.occurrence_id,
  );

  expect(
    indexNonRootParentArtifacts(
      [child, sibling, unread, parent, root],
      root.occurrence_id,
    ),
  ).toEqual(
    new Map([
      [unread.occurrence_id, null],
      [parent.occurrence_id, parent.artifact_id],
    ]),
  );
});

const fat = (wide = false): Buffer =>
  Buffer.from(fatImage([{ cpu: CPU.arm64, bytes: machoImage({}) }], wide));

const expectStreamedFatClassification = (testCase: {
  readonly slices: readonly {
    readonly cpu: { readonly type: number; readonly subtype: number };
    readonly bytes: Uint8Array;
  }[];
  readonly expected: string;
}): void => {
  const bytes = Buffer.alloc(24_128);
  const offsets = testCase.slices.map((_, index) => 20_000 + index * 4_000);
  bytes.writeUInt32BE(0xcafebabe, 0);
  bytes.writeUInt32BE(testCase.slices.length, 4);
  testCase.slices.forEach((slice, index) => {
    const entry = 8 + index * 20;
    const sliceOffset = offsets[index]!;
    bytes.writeUInt32BE(slice.cpu.type, entry);
    bytes.writeUInt32BE(slice.cpu.subtype, entry + 4);
    bytes.writeUInt32BE(sliceOffset, entry + 8);
    bytes.writeUInt32BE(slice.bytes.length, entry + 12);
    bytes.writeUInt32BE(0, entry + 16);
    Buffer.from(slice.bytes).copy(bytes, sliceOffset);
  });

  const probe = createArtifactClassificationProbe();
  const boundaries = [
    8_192,
    ...offsets.flatMap((offset) => [offset + 3, offset + 4]),
    bytes.length,
  ].sort((left, right) => left - right);
  let previous = 0;
  for (const boundary of boundaries) {
    if (boundary <= previous) continue;
    probe.write(bytes.subarray(previous, boundary));
    previous = boundary;
  }
  const evidence = probe.finish(bytes.length);
  expect(evidence.prefix.length).toBeLessThan(bytes.length);
  expect(classifyArtifactContent("native", evidence, bytes.length).format).toBe(
    testCase.expected,
  );
};

describe("bounded FAT inventory classification", () => {
  it("keeps a confirmed universal image when its slice count resembles a JVM version", () => {
    const slice = { cpu: CPU.arm64, bytes: machoImage({ cpu: CPU.arm64 }) };
    const image = fatImage(Array.from({ length: 45 }, () => slice));
    const size = MAX_JVM_CLASS_IDENTITY_BYTES + 1;
    const probe = createArtifactClassificationProbe(undefined, "member");
    probe.write(image);
    const padding = Buffer.alloc(64 * 1024);
    while (probe.length < size)
      probe.write(padding.subarray(0, size - probe.length));
    const evidence = probe.finish(size);
    expect(evidence.jvmClassScanLimited).toBe(true);
    expect(classifyArtifactContent("native.class", evidence, size)).toEqual({
      kind: "executable",
      format: "mach-o-universal",
      contentFormat: "mach-o-universal",
      contentArchitecture: null,
    });
  });

  it("identifies complete class bytes without relying on a class suffix", () => {
    const bytes = javaClassFile(0, true);
    expect(classifyArtifactBytesAtPath("renamed", bytes)).toEqual(
      classification("resource", "jvm-class"),
    );
    expect(
      classifyArtifactBytesAtPath("truncated.class", bytes.subarray(0, -1)),
    ).not.toMatchObject({ format: "jvm-class" });
  });

  it("requires the complete table and an observed slice header", () => {
    const bytes = fat();
    for (const length of [4, 7, 8, 27]) {
      expect(
        classifyArtifactBytesAtPath(
          "native",
          bytes.subarray(0, length),
          bytes.length,
        ),
      ).toEqual(classification("unknown", "unknown"));
    }
    expect(
      classifyArtifactBytesAtPath(
        "native.class",
        bytes.subarray(0, 28),
        bytes.length,
      ),
    ).toEqual(classification("unknown", "unknown"));
    expect(classifyArtifactBytesAtPath("native.class", bytes)).toEqual(
      classification("executable", "mach-o-universal"),
    );
  });

  it("does not classify known-CPU FAT archive slices as Mach-O", () => {
    const archive = arArchive();
    const bytes = Buffer.from(
      fatImage([
        { cpu: CPU.x86_64, bytes: archive },
        { cpu: CPU.arm64, bytes: archive },
      ]),
    );
    expect(classifyArtifactBytesAtPath("libfat.a", bytes)).toEqual(
      classification("unknown", "unknown"),
    );
  });

  it.each([
    ["empty table", (bytes: Buffer) => bytes.writeUInt32BE(0, 4)],
    ["slice overlapping table", (bytes: Buffer) => bytes.writeUInt32BE(0, 16)],
    ["empty slice", (bytes: Buffer) => bytes.writeUInt32BE(0, 20)],
    [
      "slice beyond file",
      (bytes: Buffer) => bytes.writeUInt32BE(bytes.length, 20),
    ],
    ["unaligned slice", (bytes: Buffer) => bytes.writeUInt32BE(4097, 16)],
    ["unsupported alignment", (bytes: Buffer) => bytes.writeUInt32BE(53, 24)],
  ] as const)("keeps %s unknown", (_label, mutate) => {
    const bytes = fat();
    mutate(bytes);
    expect(classifyArtifactBytesAtPath("native", bytes)).toEqual(
      classification("unknown", "unknown"),
    );
  });

  it("does not infer Mach-O from an out-of-bounds architecture count", () => {
    const bytes = fat();
    bytes.writeUInt32BE(0xffffffff, 4);
    expect(classifyArtifactBytesAtPath("native", bytes)).toEqual(
      classification("resource", "file"),
    );
  });

  it("does not lose unsafe FAT64 range values to number conversion", () => {
    const bytes = fat(true);
    bytes.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 16);
    expect(classifyArtifactBytesAtPath("native", bytes)).toEqual(
      classification("unknown", "unknown"),
    );
  });

  it("requires valid ranges for every declared slice", () => {
    const bytes = Buffer.from(
      fatImage([
        { cpu: CPU.arm64, bytes: machoImage({}) },
        { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
      ]),
    );
    bytes.writeUInt32BE(bytes.length, 40);
    expect(classifyArtifactBytesAtPath("native", bytes)).toEqual(
      classification("unknown", "unknown"),
    );
  });

  it("requires observed slice magic for an unknown CPU type", () => {
    const cpu = { type: 0x12345678, subtype: 0 };
    const bytes = Buffer.from(fatImage([{ cpu, bytes: machoImage({ cpu }) }]));
    expect(
      classifyArtifactBytesAtPath(
        "native",
        bytes.subarray(0, 28),
        bytes.length,
      ),
    ).toEqual(classification("unknown", "unknown"));
    expect(classifyArtifactBytesAtPath("native", bytes)).toEqual(
      classification("executable", "mach-o-universal"),
    );
  });

  it("classifies distant FAT headers from bounded streaming observations", () => {
    const cases = [
      {
        name: "Mach-O",
        slices: [{ cpu: CPU.arm64, bytes: machoImage({}) }],
        expected: "mach-o-universal",
      },
      {
        name: "archive",
        slices: [{ cpu: CPU.arm64, bytes: arArchive() }],
        expected: "unknown",
      },
      {
        name: "mixed Mach-O and archive",
        slices: [
          { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
          { cpu: CPU.arm64, bytes: arArchive() },
        ],
        expected: "unknown",
      },
    ] as const;
    for (const testCase of cases) expectStreamedFatClassification(testCase);
  });
});

it("keeps byte content format separate from path-specific package role", () => {
  const probe = createArtifactClassificationProbe();
  probe.write(Buffer.from("PK\x03\x04", "binary"));
  expect(
    classifyArtifactContent("application.apk", probe.finish(4), 4),
  ).toEqual({
    kind: "container",
    format: "apk",
    contentFormat: "zip",
    contentArchitecture: null,
  });
});

it("classifies nested HEX and S-record content as containers by bytes", () => {
  expect(
    classifyArtifactBytesAtPath(
      "firmware/update.txt",
      Buffer.from(":0300300002337A1E\n:00000001FF\n"),
    ),
  ).toEqual(classification("container", "intel-hex"));
  expect(
    classifyArtifactBytesAtPath(
      "firmware/app.s19",
      Buffer.from("S00600004844521B\n"),
    ),
  ).toEqual(classification("container", "srec"));
  expect(
    classifyArtifactBytesAtPath(
      "firmware/bad.hex",
      Buffer.from(":0300300002337A1F\n"),
    ),
  ).toEqual(classification("resource", "file"));
});

it("classifies nested UBI images as containers by a valid UBI# header", () => {
  const image = twoVolumeUbiImage();
  expect(classifyArtifactBytesAtPath("nand/rootfs.ubi", image)).toEqual(
    classification("container", "ubi-image"),
  );
  image.writeUInt32BE(0, 60);
  expect(classifyArtifactBytesAtPath("nand/rootfs.ubi", image)).toEqual(
    classification("resource", "file"),
  );
});

it("classifies a standalone vbmeta image by AVB0 magic", () => {
  expect(
    classifyArtifactBytesAtPath("vbmeta.img", sampleAndroidVbmeta()),
  ).toEqual(classification("container", "android-vbmeta"));
  expect(classifyArtifactBytesAtPath("boot.img", Buffer.from("AVBf"))).toEqual(
    classification("resource", "file"),
  );
});

it("classifies nested ESP images as containers by bytes", () => {
  const image = espImage({ segments: ESP32C3_APP_SEGMENTS });
  expect(classifyArtifactBytesAtPath("ota/update.dat", image)).toEqual(
    classification("container", "esp-image"),
  );
  expect(classifyArtifactBytesAtPath("esp8266.bin", esp8266Image())).toEqual(
    classification("resource", "file"),
  );
});

it("classifies a Prefetch header by its version tag and signature", () => {
  const prefetch = prefetchFixture({ version: "23" });
  expect(classifyArtifactBytesAtPath("CUSTOM.PF", prefetch)).toEqual({
    kind: "container",
    format: "windows-prefetch",
  });
  const noSignature = Buffer.from(prefetch);
  noSignature[4] = 0x00;
  expect(classifyArtifactBytesAtPath("CUSTOM.PF", noSignature)).toEqual({
    kind: "resource",
    format: "file",
  });
});

it("classifies nested UF2 by block magics and DfuSe by prefix and suffix", () => {
  const uf2 = uf2File(uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(300)));
  expect(classifyArtifactBytesAtPath("firmware/update.bin", uf2)).toEqual(
    classification("container", "uf2"),
  );
  expect(
    classifyArtifactBytesAtPath("firmware/short.uf2", uf2.subarray(0, 511)),
  ).toEqual(classification("resource", "file"));
  const dfu = dfuseFile({
    targets: [{ alternateSetting: 0, elements: [{ address: 0, data: [1] }] }],
  });
  expect(classifyArtifactBytesAtPath("firmware/update.dfu", dfu)).toEqual(
    classification("resource", "file"),
  );
  const probe = createArtifactClassificationProbe();
  for (let offset = 0; offset < dfu.length; offset += 5)
    probe.write(dfu.subarray(offset, offset + 5));
  expect(
    classifyArtifactContent(
      "firmware/update.bin",
      probe.finish(dfu.length),
      dfu.length,
    ),
  ).toMatchObject(classification("container", "dfuse"));
  const partial = probe.finish(dfu.length + 1);
  expect(partial.suffix).toBeUndefined();
  expect(
    classifyArtifactContent("firmware/update.bin", partial, dfu.length + 1),
  ).toMatchObject({ format: "file" });
});

it("classifies an ISO 9660 image by its sector 16 descriptor, under any name", () => {
  const { bytes } = buildIso9660Image({
    files: [{ path: "a.txt", bytes: Buffer.from("a") }],
  });
  expect(classifyArtifactBytesAtPath("media/disk.bin", bytes)).toEqual(
    classification("container", "iso9660"),
  );
  expect(
    classifyArtifactBytesAtPath("media/disk", bytes.subarray(0, 32_768 + 6)),
  ).toEqual(classification("container", "iso9660"));
  expect(
    classifyArtifactBytesAtPath(
      "media/disk.iso",
      bytes.subarray(0, 32_768 + 5),
    ),
  ).toEqual(classification("resource", "file"));
  const splitAt = 32_768 + 3;
  const truncated = createArtifactClassificationProbe();
  truncated.write(bytes.subarray(0, splitAt));
  expect(truncated.finish(splitAt).iso9660Descriptor).toBeUndefined();

  const split = createArtifactClassificationProbe();
  split.write(bytes.subarray(0, splitAt));
  split.write(bytes.subarray(splitAt));
  expect(split.finish(bytes.length).iso9660Descriptor).toEqual(
    bytes.subarray(32_768, 32_768 + 6),
  );

  const damaged = Buffer.from(bytes);
  damaged.write("CD002", 32_769, "latin1");
  expect(classifyArtifactBytesAtPath("media/disk.iso", damaged)).toEqual(
    classification("resource", "file"),
  );
});

it("classifies a $MFT stream by its FILE record header, under any name", () => {
  const mft = Buffer.alloc(2_048);
  mft.write("FILE", 0, "latin1");
  mft.writeUInt32LE(1024, 28);
  for (const path of ["evidence/$MFT", "evidence/mft.raw", "evidence/records"])
    expect(classifyArtifactBytesAtPath(path, mft)).toEqual(
      classification("executable", "ntfs-mft"),
    );
});

it("leaves plain content beginning with FILE unclassified as MFT", () => {
  const text = Buffer.from(
    "FILE is a plain text prefix, not an NTFS record header",
  );
  expect(
    classifyArtifactBytesAtPath("evidence/readme.txt", text),
  ).toMatchObject({
    format: "file",
  });
});

it("classifies FIT only with a complete top-level images name in the probe", () => {
  const images = [{ name: "kernel", data: Buffer.from("kernel") }];
  const late = devicetreeFixture({
    name: "",
    properties: { padding: Buffer.alloc(4096) },
    children: [{ name: "images" }],
  });
  const configurationsFirst = devicetreeFixture({
    name: "",
    children: [{ name: "configurations" }, { name: "images" }],
  });
  for (const [path, bytes] of [
    ["firmware/boot.itb", fitFixture({ images })],
    ["firmware/boot", configurationsFirst],
  ] as const)
    expect(classifyArtifactBytesAtPath(path, bytes)).toEqual(
      classification("container", "fit"),
    );
  const split = late.indexOf(Buffer.from("images\0")) + 3;
  const probe = createArtifactClassificationProbe();
  probe.write(late.subarray(0, split));
  expect(
    classifyArtifactContent(
      "firmware/boot.itb",
      probe.finish(late.length),
      late.length,
    ).format,
  ).toBe("devicetree");
  probe.write(late.subarray(split));
  expect(
    classifyArtifactContent(
      "firmware/board.dtb",
      probe.finish(late.length),
      late.length,
    ),
  ).toMatchObject(classification("container", "fit"));
  expect(
    classifyArtifactBytesAtPath("firmware/board.dtb", devicetreeFixture()),
  ).toEqual(classification("resource", "devicetree"));
  expect(
    classifyArtifactBytesAtPath(
      "firmware/board.dtb",
      fitFixture({ images, version: 15 }),
    ),
  ).toEqual(classification("resource", "file"));
});

describe("FAT prefix observation coverage", () => {
  it("recognizes a preview JVM class with a split header", () => {
    const bytes = javaClassFile();
    bytes.writeUInt16BE(0xffff, 4);
    const probe = createArtifactClassificationProbe(undefined, "member");
    probe.write(bytes.subarray(0, 8));
    probe.write(bytes.subarray(8));

    const evidence = probe.finish(bytes.length);
    expect(evidence.fatHeader).toMatchObject({
      state: "not-fat",
      jvmClass: { minor_version: 0xffff },
    });
    expect(
      classifyArtifactContent("renamed", evidence, bytes.length).format,
    ).toBe("jvm-class");
  });

  it("observes a FAT table and thin header split across chunks", () => {
    const bytes = fatImage([{ cpu: CPU.arm64, bytes: machoImage({}) }]);
    const { offset } = fatSliceRange(bytes, 0);
    const probe = createArtifactClassificationProbe();
    let previous = 0;
    for (const end of [4, 12, offset + 2, offset + 7, bytes.length]) {
      probe.write(bytes.subarray(previous, end));
      previous = end;
    }

    const evidence = probe.finish(bytes.length);
    expect(evidence.fatHeader.state).toBe("parsed");
    expect(evidence.fatSliceHeadersByOffset.get(offset)?.magic).toBe(
      0xcffaedfe,
    );
    expect(
      classifyArtifactContent("native", evidence, bytes.length),
    ).toMatchObject({
      format: "mach-o-universal",
      contentFormat: "mach-o-universal",
    });
  });

  it("does not invent an observation for a header beyond the retained prefix", () => {
    const bytes = Buffer.alloc(8_224);
    bytes.writeUInt32BE(0xcafebabe, 0);
    bytes.writeUInt32BE(2, 4);
    for (const [index, slice] of [
      { cpu: CPU.x86_64, offset: 4_096 },
      { cpu: CPU.arm64, offset: 8_192 },
    ].entries()) {
      const entry = 8 + index * 20;
      bytes.writeUInt32BE(slice.cpu.type, entry);
      bytes.writeUInt32BE(slice.cpu.subtype, entry + 4);
      bytes.writeUInt32BE(slice.offset, entry + 8);
      bytes.writeUInt32BE(32, entry + 12);
      bytes.writeUInt32BE(12, entry + 16);
      bytes.writeUInt32LE(0xfeedfacf, slice.offset);
      bytes.writeUInt32LE(slice.cpu.type, slice.offset + 4);
      bytes.writeUInt32LE(slice.cpu.subtype, slice.offset + 8);
    }

    const probe = createArtifactClassificationProbe();
    probe.write(bytes.subarray(0, 8_192));
    const evidence = probe.finish(bytes.length);

    expect(evidence.fatHeader.state).toBe("parsed");
    expect(evidence.fatSliceHeadersByOffset.get(4_096)?.magic).toBe(0xcffaedfe);
    expect(evidence.fatSliceHeadersByOffset.has(8_192)).toBe(false);
  });
});

describe("bounded FAT inventory classification", () => {
  it.each([NaN, Infinity, -1, 8.5, Number.MAX_SAFE_INTEGER + 1, 27])(
    "keeps invalid or contradictory file size %s unknown",
    (size) => {
      const bytes = fat();
      expect(classifyArtifactBytesAtPath("native", bytes, size)).toEqual(
        classification("unknown", "unknown"),
      );
    },
  );
});

it("classifies a streamed XML plist whose prolog passes the retained prefix", () => {
  const prolog = `<?xml version="1.0"?><!--${" ".repeat(9_000)}-->`;
  const probe = createArtifactClassificationProbe();
  const plist = Buffer.from(`${prolog}<plist version="1.0"><dict/></plist>`);
  for (let offset = 0; offset < plist.length; offset += 4_096)
    probe.write(plist.subarray(offset, offset + 4_096));
  const evidence = probe.finish(plist.length);
  expect(evidence.xmlPlistSignature).toBe(true);
  expect(
    classifyArtifactContent("state.archive", evidence, plist.length),
  ).toMatchObject(classification("plist", "plist"));
  const other = createArtifactClassificationProbe();
  const root = Buffer.from(`${prolog}<root><plist/></root>`);
  other.write(root);
  expect(other.finish(root.length).xmlPlistSignature).toBe(false);
});

it.each([
  ["<plist", "/", true],
  ["<plist", "[", false],
  ["<!DOCTYPE plist", "[", true],
  ["<!DOCTYPE plist", "/", false],
])(
  "classifies a plist name split before its delimiter (%s, %s)",
  (name, delimiter, expected) => {
    const probe = createArtifactClassificationProbe();
    probe.write(Buffer.from(name));
    probe.write(Buffer.from(delimiter));
    expect(probe.finish(name.length + delimiter.length).xmlPlistSignature).toBe(
      expected,
    );
  },
);

it("preserves path-selected inventory roles for XML content", () => {
  const xml = Buffer.from(
    '<?xml version="1.0"?><plist version="1.0"><dict/></plist>',
  );
  expect(classifyArtifactBytesAtPath("state.archive", xml)).toEqual(
    classification("plist", "plist"),
  );
  expect(classifyArtifactBytesAtPath("state.js", xml)).toEqual(
    classification("javascript", "javascript-bundle"),
  );
  expect(classifyArtifactBytesAtPath("state.map", xml)).toEqual(
    classification("source-map", "source-map"),
  );
  expect(classifyArtifactBytesAtPath("state.asar", xml)).toEqual(
    classification("resource", "file"),
  );
});

it.each(["", "node=labé "])("classifies auditd with node prefix %j", (node) => {
  const bytes = Buffer.from(
    node + "type=SYSCALL msg=audit(1700000000.123:1000): success=yes\n",
  );
  const probe = createArtifactClassificationProbe();
  probe.write(bytes);
  expect(
    classifyArtifactContent(
      "/var/log/audit/audit.log",
      probe.finish(bytes.length),
      bytes.length,
    ),
  ).toEqual({
    kind: "resource",
    format: "auditd-log",
    contentFormat: "auditd-log",
    contentArchitecture: null,
  });
});

describe("extended artifact signature classification", () => {
  it("classifies single-stream compression formats and rejects malformed GZIP headers", () => {
    const gzipBytes = Buffer.from([
      0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03,
    ]);
    expect(classifyArtifactBytesAtPath("payload.gz", gzipBytes)).toEqual(
      classification("container", "gzip"),
    );

    expect(
      classifyArtifactBytesAtPath("short.bin", Buffer.from([0x1f, 0x8b])),
    ).toEqual(classification("resource", "file"));
    expect(
      classifyArtifactBytesAtPath(
        "wrong-cm.bin",
        Buffer.from([0x1f, 0x8b, 0x07, 0x00, 0, 0, 0, 0, 0, 0]),
      ),
    ).toEqual(classification("resource", "file"));
    expect(
      classifyArtifactBytesAtPath(
        "reserved-flg.bin",
        Buffer.from([0x1f, 0x8b, 0x08, 0x20, 0, 0, 0, 0, 0, 0]),
      ),
    ).toEqual(classification("resource", "file"));

    const bzipBytes = Buffer.from([0x42, 0x5a, 0x68, 0x39]);
    expect(classifyArtifactBytesAtPath("payload.bz2", bzipBytes)).toEqual(
      classification("container", "bzip2"),
    );

    const xzBytes = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
    expect(classifyArtifactBytesAtPath("payload.xz", xzBytes)).toEqual(
      classification("container", "xz"),
    );
  });

  it("classifies advanced multi-file archives without misclassifying native binaries as TAR", () => {
    const sevenZipBytes = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
    expect(classifyArtifactBytesAtPath("archive.7z", sevenZipBytes)).toEqual(
      classification("container", "7z"),
    );

    const elfWithUstar = Buffer.alloc(512);
    minimalElfImage().copy(elfWithUstar, 0);
    elfWithUstar.write("ustar", 257, "ascii");
    expect(classifyArtifactBytesAtPath("native.elf", elfWithUstar)).toEqual(
      classification("executable", "elf"),
    );
  });

  it("classifies bytecode and web formats and requires complete headers", () => {
    const wasmBytes = Buffer.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ]);
    expect(classifyArtifactBytesAtPath("module.wasm", wasmBytes)).toEqual(
      classification("executable", "wasm"),
    );

    expect(
      classifyArtifactBytesAtPath(
        "truncated.wasm",
        Buffer.from([0x00, 0x61, 0x73, 0x6d]),
      ),
    ).toEqual(classification("resource", "file"));
    expect(
      classifyArtifactBytesAtPath(
        "v2.wasm",
        Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]),
      ),
    ).toEqual(classification("resource", "file"));

    const dexBytes = Buffer.from([
      0x64, 0x65, 0x78, 0x0a, 0x30, 0x33, 0x35, 0x00,
    ]);
    expect(classifyArtifactBytesAtPath("classes.dex", dexBytes)).toEqual(
      classification("executable", "dex"),
    );
  });

  it("classifies database formats", () => {
    const sqliteBytes = Buffer.concat([
      Buffer.from("SQLite format 3\0"),
      Buffer.alloc(84),
    ]);
    expect(classifyArtifactBytesAtPath("app.db", sqliteBytes)).toEqual(
      classification("resource", "sqlite"),
    );

    const nonTerminatedSqliteText = Buffer.from(
      "SQLite format 3: notes on database header layout",
      "ascii",
    );
    expect(
      classifyArtifactBytesAtPath("notes.txt", nonTerminatedSqliteText).format,
    ).toBe("file");
  });

  it("reports unavailable child inventory coverage for unread archives", () => {
    for (const format of ["7z", "tar", "bzip2", "xz"] as const) {
      const res = inventoryCoverage(format, undefined, {
        status: "complete",
        limitations: [],
      });
      expect(res.coverage).toEqual({
        scope: "container-entries",
        status: "unknown",
      });
      expect(res.limitations).toContain(
        `${format} child inventory reader is unavailable.`,
      );
    }
  });
});
