import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { amigaLoadFile, amigaObjectFile } from "../domain/amigaHunk.fixture.js";
import { parseAmigaHunk } from "../domain/amigaHunk.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const CODE = Buffer.from([0x4e, 0x75, 0x4e, 0x75]);
const DATA = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x00]);

const loadFile = () =>
  amigaLoadFile({
    libraries: ["dos.library"],
    hunks: [
      {
        type: "code",
        bytes: CODE,
        memory: "chip",
        name: "start",
        relocs: [{ kind: "reloc32", target: 1, offsets: [0] }],
        symbols: [{ name: "start", offset: 0 }],
        debug: Buffer.from("dbg"),
      },
      {
        type: "data",
        bytes: DATA,
        memory: "fast",
        relocs: [{ kind: "drel32", target: 0, offsets: [0, 4] }],
      },
      { type: "bss", longwords: 4, memory: "extended", extendedFlags: 0x2 },
    ],
  });

it("inventories a load file and extracts stored code and data hunks", async () => {
  const bytes = loadFile();
  const drel = bytes.indexOf(Buffer.from([0x00, 0x00, 0x03, 0xf7]));
  expect(bytes.readUInt16BE(drel + 4)).toBe(2);
  expect(bytes.readUInt16BE(drel + 6)).toBe(0);
  expect(bytes.readUInt16BE(drel + 8)).toBe(0);
  expect(bytes.readUInt16BE(drel + 10)).toBe(4);
  const parsed = parseAmigaHunk(bytes);
  const path = await createTestTempFile(
    "rea-amiga-hunk-",
    "program.hunk",
    bytes,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("amiga-hunk");
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    artifact_kind: "container",
    format_metadata: {
      kind: "amiga-hunk",
      file_kind: "load",
      resident_libraries: ["dos.library"],
      first_hunk: 0,
      last_hunk: 2,
      hunks: [
        {
          index: 0,
          type: "code",
          memory: "chip",
          name: "start",
          relocations: [{ kind: "reloc32", target_hunk: 1, count: 1 }],
          symbols: [{ name: "start", offset: 0 }],
          debug: true,
        },
        {
          index: 1,
          type: "data",
          memory: "fast",
          relocations: [{ kind: "drel32", target_hunk: 0, count: 2 }],
          debug: false,
        },
        {
          index: 2,
          type: "bss",
          memory: "extended",
          extended_flags: 2,
          stored_bytes: null,
          file_offset: null,
        },
      ],
    },
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.source_location,
        row.format_metadata,
      ]),
  ).toEqual(
    parsed.entries.map((entry) => [
      entry.path,
      { offset: entry.byteOffset, length: entry.storedBytes },
      {
        kind: "amiga-hunk-entry",
        hunk: entry.hunk,
        role: entry.role,
        memory: entry.memory,
        extended_flags: entry.extendedFlags,
        declared_bytes: entry.declaredBytes,
        stored_bytes: entry.storedBytes,
      },
    ]),
  );
  expect(parsed.entries.map((entry) => entry.path)).toEqual([
    "hunk-0-code.bin",
    "hunk-1-data.bin",
  ]);

  const directory = await createTestTempDirectory("rea-amiga-hunk-extract-");
  const source = join(directory, "program.hunk");
  await writeFile(source, bytes);
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: source,
      inputFormat: "amiga-hunk",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(
      (await readFile(join(extracted.output_root, "hunk-0-code.bin"))).equals(
        CODE,
      ),
    ).toBe(true);
    expect(
      (await readFile(join(extracted.output_root, "hunk-1-data.bin"))).equals(
        DATA,
      ),
    ).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("lists object units in metadata and extracts no entries", async () => {
  const bytes = amigaObjectFile([
    { name: "obj.o", hunks: [{ type: "code", bytes: CODE }] },
    {
      name: "next.o",
      hunks: [{ type: "data", bytes: DATA, unknownBeforeEnd: 0x3ef }],
    },
  ]);
  const snapshot = await scanCanonicalArtifactInventory(
    await createTestTempFile("rea-amiga-hunk-unit-", "obj.o", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => row.logical_path),
  ).toEqual([]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "amiga-hunk",
      file_kind: "object",
      units: [
        { index: 0, name: "obj.o" },
        { index: 1, name: "next.o" },
      ],
    },
  });
});

it("extracts both load hunks across a file-level debug block", async () => {
  const plain = amigaLoadFile({
    hunks: [
      { type: "code", bytes: CODE },
      { type: "data", bytes: DATA },
    ],
  });
  const debug = Buffer.from([0, 0, 3, 0xf1, 0, 0, 0, 1, 68, 66, 71, 33]);
  const bytes = Buffer.concat([
    plain.subarray(0, 44),
    debug,
    plain.subarray(44),
  ]);
  const directory = await createTestTempDirectory("rea-hunk-file-debug-");
  const path = join(directory, "program.hunk");
  await writeFile(path, bytes);
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.coverage.status).toBe("complete");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "amiga-hunk",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    for (const [name, expected] of [
      ["hunk-0-code.bin", CODE],
      ["hunk-1-data.bin", DATA],
    ] as const)
      expect(
        (await readFile(join(extracted.output_root, name))).equals(expected),
      ).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("reports a load header cut after its magic as a truncated Amiga Hunk", async () => {
  const bytes = Buffer.from([0x00, 0x00, 0x03, 0xf3]);
  const path = await createTestTempFile(
    "rea-amiga-hunk-short-",
    "program.hunk",
    bytes,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("amiga-hunk");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "amiga-hunk",
      file_kind: "load",
      limitations: [{ kind: "truncated" }],
    },
  });
});

it.each([
  { kind: "drel32" as const, marker: Buffer.from([0x00, 0x00, 0x03, 0xf7]) },
  {
    kind: "reloc32short" as const,
    marker: Buffer.from([0x00, 0x00, 0x03, 0xfc]),
  },
])(
  "reports nonzero $kind relocation alignment padding as unknown coverage while keeping zero padding complete",
  async ({ kind, marker }) => {
    const clean = amigaLoadFile({
      hunks: [
        { type: "code", bytes: CODE },
        {
          type: "data",
          bytes: DATA,
          relocs: [{ kind, target: 0, offsets: [0, 4] }],
        },
      ],
    });
    const cleanPath = await createTestTempFile(
      `rea-amiga-${kind}-clean-`,
      "program.hunk",
      clean,
    );
    const cleanSnapshot = await scanCanonicalArtifactInventory(cleanPath);
    expect(cleanSnapshot.coverage).toEqual({
      scope: "container-entries",
      status: "complete",
    });
    const baselineLimitation =
      "Amiga Hunk inventory lists hunks, memory flags, relocation counts, symbol names and debug presence, and serves each stored code and data hunk at its file range. Relocations are not applied, the executable is not run, and the container does not name a CPU.";
    expect(cleanSnapshot.limitations).toEqual([baselineLimitation]);

    const dirty = Buffer.from(clean);
    const padOffset = dirty.indexOf(marker) + 14;
    dirty[padOffset + 1] = 0xad;
    const parsed = parseAmigaHunk(dirty);
    expect(parsed.hunks[1]?.relocations).toEqual([
      { kind, targetHunk: 0, count: 2 },
    ]);
    expect(parsed.limitations).toEqual([
      {
        kind: "padding",
        offset: padOffset + 1,
        detail: `Nonzero Amiga Hunk relocation alignment padding (2 byte(s), first nonzero byte at offset ${String(padOffset + 1)}) is not exposed as an entry.`,
      },
    ]);

    const dirtyPath = await createTestTempFile(
      `rea-amiga-${kind}-dirty-`,
      "program.hunk",
      dirty,
    );
    const dirtySnapshot = await scanCanonicalArtifactInventory(dirtyPath);
    expect(dirtySnapshot.coverage).toEqual({
      scope: "container-entries",
      status: "unknown",
    });
    expect(dirtySnapshot.limitations).toEqual([
      baselineLimitation,
      parsed.limitations[0]!.detail,
    ]);
    expect(dirtySnapshot.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "hunk-0-code.bin",
      "hunk-1-data.bin",
    ]);
  },
);

it("reports bytes after name terminators in load and object files as unknown coverage", async () => {
  const object = amigaObjectFile([
    { name: "unit1", hunks: [{ type: "code", bytes: CODE }] },
  ]);
  for (const { clean, name, occurrences } of [
    { clean: loadFile(), name: "start", occurrences: 2 },
    { clean: object, name: "unit1", occurrences: 1 },
  ]) {
    expect(parseAmigaHunk(clean).limitations).toEqual([]);
    const dirty = Buffer.from(clean);
    const offsets: number[] = [];
    for (
      let at = dirty.indexOf(`${name}\0`);
      at !== -1;
      at = dirty.indexOf(`${name}\0`, at + 1)
    ) {
      offsets.push(at + name.length + 1);
      dirty[at + name.length + 1] = 0x41;
      dirty[at + name.length + 2] = 0x42;
    }
    expect(offsets).toHaveLength(occurrences);

    const { limitations, ...parsed } = parseAmigaHunk(dirty);
    expect(parsed).toEqual(
      expect.objectContaining({
        hunks: parseAmigaHunk(clean).hunks,
        units: parseAmigaHunk(clean).units,
      }),
    );
    expect(limitations).toEqual([
      {
        kind: "padding",
        offset: offsets[0],
        detail: `${String(occurrences * 2)} nonzero byte(s) after Amiga Hunk name terminators, the first at offset ${String(offsets[0])}, are not part of any reported name.`,
      },
    ]);
    const snapshot = await scanCanonicalArtifactInventory(
      await createTestTempFile("rea-amiga-name-", "program.hunk", dirty),
    );
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContain(limitations[0]!.detail);
  }
});
