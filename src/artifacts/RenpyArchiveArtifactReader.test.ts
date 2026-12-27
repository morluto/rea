import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  PYTHON_RENPY_ARCHIVES,
  renpyArchive,
  renpyIndex,
} from "../domain/renpyArchive.fixture.js";
import {
  DEFAULT_RENPY_INDEX_LIMITS,
  readRenpyIndex,
  type RenpyIndexLimits,
} from "./renpyIndexPickle.js";
import type { ArtifactEntry } from "../resources/index.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { RenpyArchiveArtifactReader } from "./RenpyArchiveArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const DATA = Buffer.from("hello world");
const INDEX = renpyIndex([["a.txt", [{ offset: 25, length: 11 }]]]);

const readerFor = async (
  bytes: Buffer,
  limits: Partial<RenpyIndexLimits> = {},
  expandedBytes?: number,
) =>
  new RenpyArchiveArtifactReader(
    await createTestTempFile("rea-renpy-", "data.rpa", bytes),
    undefined,
    expandedBytes,
    { ...DEFAULT_RENPY_INDEX_LIMITS, ...limits },
  );
const read = async (...args: Parameters<typeof readerFor>) =>
  readArtifactEntries(await readerFor(...args));

describe("Ren'Py archive reader", () => {
  it.each(PYTHON_RENPY_ARCHIVES)(
    "extracts a $name written by Python",
    async ({ bytes }) => {
      const { contents, coverage } = await read(bytes);
      expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
      expect(
        [...contents].map(([path, content]) => [
          path,
          content.toString("latin1"),
        ]),
      ).toEqual([
        ["script.rpyc", "RENPY RPC2"],
        ["images/bg caf\u00e9.png", "\u0089PNG"],
        ["empty.txt", ""],
      ]);
    },
  );

  it("reports a padding marker before the index without a matching member", async () => {
    const data = Buffer.concat([DATA, Buffer.from("Made with Ren'Py.")]);
    const { contents, coverage } = await read(renpyArchive(data, INDEX));
    expect(contents.get("a.txt")?.equals(DATA)).toBe(true);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining(
            "17 byte(s) in 1 range(s) starting at offset 36",
          ),
        ],
      },
    ]);
  });

  it("reports bytes after the index", async () => {
    const { contents, coverage } = await read(
      renpyArchive(DATA, INDEX, { tail: Buffer.alloc(3) }),
    );
    expect(contents.get("a.txt")?.toString()).toBe("hello world");
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("3 byte(s) in 1 range(s)")],
      },
    ]);
  });

  it("refuses to open a member whose bytes are partly in the index", async () => {
    const reader = await readerFor(
      renpyArchive(
        DATA,
        renpyIndex([["a.txt", [{ offset: 25, length: 11, prefix: "x" }]]]),
      ),
    );
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(entries[0]).toMatchObject({
        byteOffset: null,
        declaredSize: null,
      });
      await expect(reader.open(entries[0]!)).rejects.toMatchObject({
        reason: "unavailable",
      });
    } finally {
      await reader.close();
    }
  });
});

describe("Ren'Py archive index", () => {
  it.each([
    ["bytes that are not zlib", { stored: Buffer.from("plain") }, "malformed"],
    [
      "a cut zlib stream",
      { stored: deflateSync(INDEX).subarray(0, -6) },
      "truncated",
    ],
    [
      "a pickle that calls a function",
      { stored: deflateSync(Buffer.from("cos\nsystem\n(S'x'\ntR.")) },
      "malformed",
    ],
    [
      "an entry that is not a byte range",
      { stored: deflateSync(Buffer.from("(dS'a'\n(lS'b'\nas.")) },
      "malformed",
    ],
  ])("refuses %s", async (_name, options, kind) => {
    await expect(
      read(renpyArchive(DATA, INDEX, options)),
    ).rejects.toMatchObject({
      parseFailure: { kind, format: "renpy-archive" },
    });
  });

  it("bounds a list of ranges that many files share", () => {
    const memoize = Buffer.from([0x94]);
    const recall = Buffer.from([0x68, 0]);
    const range = Buffer.from([0x4b, 25, 0x4b, 1, 0x86]);
    const list = (count: number) =>
      Buffer.concat([
        Buffer.from("]"),
        Buffer.from("("),
        Buffer.alloc(range.length * count, range),
        Buffer.from("e"),
      ]);
    const name = (value: string) =>
      Buffer.concat([Buffer.from([0x8c, value.length]), Buffer.from(value)]);
    const index = (...items: readonly Buffer[]) =>
      Buffer.concat([
        Buffer.from([0x80, 4, 0x7d, 0x28]),
        ...items,
        Buffer.from("u."),
      ]);
    const sharedRanges = (files: number) =>
      index(
        name("first"),
        list(500),
        memoize,
        ...Array.from({ length: files }, (_, at) => [
          name(String(at)),
          recall,
        ]).flat(),
      );
    const readIndex = (pickle: Buffer) =>
      readRenpyIndex(deflateSync(pickle), 0, {
        ...DEFAULT_RENPY_INDEX_LIMITS,
        maxIndexBytes: 1024 * 1024,
      });
    expect(readIndex(sharedRanges(2)).files).toHaveLength(3);
    expect(() => readIndex(sharedRanges(60))).toThrow(
      "index needs more than 1048576 bytes",
    );
  });

  it.each([
    ["lists", "(", "]", "1}."],
    ["nested tuples", "N", "\x85", "0}."],
    ["calls", "cx\ny\nq\0(", "h\0)R", "1}."],
    ["memo entries", "(", "N\x94", "1}."],
    ["recalled values", "Nq\0(", "h\0", "1}."],
    ["marks", "", "(1", "}."],
    ["extension references", "(", "\x82\x01", "1}."],
    ["object states", "cx\ny\n)R", "Nb", "0}."],
    ["set items", "\x8f", "(N\x90", "0}."],
    ["dictionaries", "(", "}NNs", "1}."],
  ])("counts discarded %s in an index", (_name, start, repeated, end) => {
    const stored = deflateSync(
      Buffer.from(start + repeated.repeat(20_000) + end, "latin1"),
    );
    const readWith = (maxIndexMemory: number) =>
      readRenpyIndex(stored, 0, {
        ...DEFAULT_RENPY_INDEX_LIMITS,
        maxIndexMemory,
      }).files;
    expect(readWith(DEFAULT_RENPY_INDEX_LIMITS.maxIndexMemory)).toEqual([]);
    expect(() => readWith(256 * 1024)).toThrow("262144 bytes of memory");
  });

  it("bounds index bytes, pickle steps and member bytes", async () => {
    const bytes = renpyArchive(DATA, INDEX);
    for (const limits of [
      { maxIndexBytes: INDEX.length - 1 },
      { maxIndexMemory: 512 },
      { maxIndexSteps: 5 },
    ])
      await expect(read(bytes, limits)).rejects.toMatchObject({
        reason: "limit",
      });
    await expect(read(bytes, {}, DATA.length - 1)).rejects.toMatchObject({
      reason: "limit",
    });
  });
});

it("inventories and extracts members through the registered workflows", async () => {
  const path = await createTestTempFile(
    "rea-renpy-",
    "data.rpa",
    PYTHON_RENPY_ARCHIVES[0]!.bytes,
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.map((row) => [
      row.logical_path,
      row.format_metadata?.kind,
    ]),
  ).toEqual(
    expect.arrayContaining([
      [".", "renpy-archive"],
      ["script.rpyc", "renpy-archive-entry"],
      ["empty.txt", "renpy-archive-entry"],
    ]),
  );

  const resourceScope = new ArtifactResourceScope();
  try {
    const { output_root: root } = await extractArtifact({
      inputPath: path,
      inputFormat: "renpy-archive",
      outputRoot: join(dirname(path), "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    for (const [name, expected] of [
      ["script.rpyc", Buffer.from("RENPY RPC2")],
      ["empty.txt", Buffer.alloc(0)],
    ] as const)
      expect((await readFile(join(root, name))).equals(expected)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});
