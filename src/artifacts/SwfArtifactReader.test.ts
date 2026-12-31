import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import {
  collectArtifactTraversal,
  collectEntries,
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { embeddedImages } from "../../tests/fixtures/swfImage.js";
import {
  swfBinaryData,
  swfMovie,
  swfTag,
  traceAbc,
} from "../../tests/fixtures/swfMovie.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { sha256 } from "../../tests/support/sha256.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import * as blocks from "../compression/LzmaBlock.js";
import { SwfArtifactReader } from "./SwfArtifactReader.js";

it.each(["FWS", "CWS"])(
  "reads a %s movie with bytes appended after it and reports them",
  async (signature) => {
    const movie = swfMovie(
      [swfBinaryData(3, Buffer.from("payload")), swfTag(12, Buffer.of(7, 0))],
      signature,
    );
    const inventory = async (bytes: Buffer) => {
      const path = await createTestTempFile("rea-swf-", "movie.swf", bytes);
      const reader = new SwfArtifactReader(path);
      try {
        const observed = await collectEntriesWithCoverage(reader);
        return { ...observed, metadata: reader.formatMetadata() };
      } finally {
        await reader.close();
      }
    };
    const plain = await inventory(movie);
    expect(plain.entries).toMatchObject([
      { path: "binary-data/3.bin", declaredSize: 7 },
      { path: "scripts/1.avm1", declaredSize: 2 },
    ]);
    expect(plain.coverage).toEqual([{ status: "complete", limitations: [] }]);

    expect(await inventory(Buffer.concat([movie, Buffer.from("PK")]))).toEqual({
      ...plain,
      coverage: [
        {
          status: "unknown",
          limitations: [
            `2 byte(s) after the SWF movie, starting at offset ${String(movie.length)}, were not exposed as entries.`,
          ],
        },
      ],
    });
  },
);

it.each([
  [18, 0x7f],
  [45, 0xff],
])(
  "skips a reserved compression format in tag %i without losing adjacent streams",
  async (code, flags) => {
    const frame = (tag: number, encoding: number, value: number) => [
      swfTag(tag, Buffer.of(0x0e, encoding, 1, 0)),
      swfTag(19, Buffer.of(value)),
      swfTag(1),
    ];
    const movie = swfMovie([
      ...frame(45, 0x6a, 1),
      ...frame(code, flags, 2),
      ...frame(45, 0xb6, 3),
    ]);
    const path = await createTestTempFile("rea-swf-", "movie.swf", movie);
    const { contents, coverage } = await readArtifactEntries(
      new SwfArtifactReader(path),
    );
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "An SWF sound stream header uses a reserved compression format and was skipped.",
          "An SWF sound block without a readable header on its timeline was skipped.",
        ],
      },
    ]);
    expect([...contents]).toEqual([
      ["audio/streams/1/1.bin", Buffer.of(1)],
      ["audio/streams/2/3.bin", Buffer.of(3)],
    ]);
  },
);

it("gives no source location for an image whose stray markers were removed", async () => {
  const { jpeg } = embeddedImages();
  const tables = jpeg.indexOf(Buffer.of(255, 219));
  const spliced = Buffer.concat([
    jpeg.subarray(0, tables),
    Buffer.of(255, 217, 255, 216),
    jpeg.subarray(tables),
  ]);
  const movie = swfMovie([
    swfTag(21, Buffer.concat([Buffer.of(1, 0), jpeg])),
    swfTag(21, Buffer.concat([Buffer.of(2, 0), spliced])),
  ]);
  const path = await createTestTempFile("rea-swf-", "movie.swf", movie);
  const reader = closedAfterTest(new SwfArtifactReader(path));
  expect(await collectEntries(reader)).toMatchObject([
    {
      path: "images/1.jpeg",
      byteOffset: movie.indexOf(jpeg),
    },
    {
      path: "images/2.jpeg",
      declaredSize: jpeg.length,
      byteOffset: null,
    },
  ]);
});

it("cancels ZWS expansion before publishing entries and permits a fresh read", async () => {
  const bytes = swfMovie([swfTag(12, Buffer.of(7, 0))], "ZWS");
  const path = await createTestTempFile("rea-zws-abort-", "movie.swf", bytes);
  const reader = new SwfArtifactReader(path);
  const controller = new AbortController();
  const reason = new Error("cancel SWF decompression");
  const decode = blocks.decodeLzmaBlock;
  const spy = vi
    .spyOn(blocks, "decodeLzmaBlock")
    .mockImplementationOnce((input, size, maximum, signal) => {
      expect(signal).toBe(controller.signal);
      const pending = decode(input, size, maximum, signal);
      globalThis.setImmediate(() => controller.abort(reason));
      return pending;
    });
  try {
    await expect(
      collectArtifactTraversal(reader.entries(controller.signal)),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(reader.formatMetadata()).toBeUndefined();
    expect(await collectEntries(reader)).toMatchObject([
      { path: "scripts/1.avm1" },
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
    await reader.close();
  }
});

it("inventories scripts and embedded movies of plain and compressed SWF files", async () => {
  const root = await createTestTempDirectory("rea-swf-");
  const inventory = async (path: string) => {
    const scanned = await scanCanonicalArtifactInventory(path);
    expect(scanned.manifest.root_format).toBe("swf");
    expect(scanned.coverage.status).toBe("complete");
    return scanned;
  };
  const child = swfMovie([swfTag(222, Buffer.alloc(64, 0x63))]);
  const abc = traceAbc();
  const tags = [
    swfTag(69, Buffer.from([8, 0, 0, 0])),
    swfTag(82, Buffer.concat([Buffer.from("\x01\0\0\0../unsafe\0"), abc])),
    swfBinaryData(3, child),
    swfBinaryData(4, Buffer.from("plain data")),
    swfBinaryData(7, child),
    swfTag(76, Buffer.from("\x01\0\x07\0Example.Child\0")),
  ];
  const fws = swfMovie(tags);
  const cws = swfMovie(tags, "CWS");
  const fwsPath = join(root, "uncompressed.dat");
  const cwsPath = join(root, "compressed.dat");
  await writeFile(fwsPath, fws);
  await writeFile(cwsPath, cws);

  const plain = await inventory(fwsPath);
  const packed = await inventory(cwsPath);
  expect(plain.manifest.root_sha256).toBe(sha256(fws));
  expect(packed.manifest.root_sha256).toBe(sha256(cws));
  for (const [movie, signature] of [
    [plain, "FWS"],
    [packed, "CWS"],
  ] as const) {
    expect(movie.occurrences[0]?.format_metadata).toMatchObject({
      kind: "swf",
      signature,
      normalized_sha256: sha256(fws),
      normalized_bytes: fws.length,
      stage_twips: { x_min: -10, x_max: 20, y_min: -2, y_max: 21 },
      frame_rate: 24.5,
      frame_count: 1,
      action_script_3: true,
      top_level_tag_counts: [
        { code: 0, count: 1 },
        { code: 69, count: 1 },
        { code: 76, count: 1 },
        { code: 82, count: 1 },
        { code: 87, count: 3 },
      ],
    });
    expect(movie.occurrences.slice(1).map((row) => row.logical_path)).toEqual([
      "binary-data/3.swf",
      "binary-data/4.bin",
      "binary-data/7.swf",
      "scripts/1.abc",
    ]);
  }
  const [, first, opaque, selected, script] = packed.occurrences;
  if (script === undefined) throw new Error("Missing ABC block");
  expect(script.format_metadata).toMatchObject({
    kind: "swf-script",
    tag_code: 82,
    abc_name: "../unsafe",
    abc_flags: 1,
    abc: {
      status: "decoded",
      methods: [
        {
          method_index: 0,
          parameters: [],
          return_type: null,
          reconstruction: { status: "inferred", source: 'trace("hello");' },
        },
      ],
    },
    normalized_payload_offset: fws.indexOf(abc),
  });
  expect(plain.occurrences[4]?.source_location).toEqual({
    offset: fws.indexOf(abc),
    length: abc.length,
  });
  expect(script.source_location).toBeNull();
  if (first === undefined || selected === undefined)
    throw new Error("Missing embedded movie");
  expect(first.artifact_id).toBe(selected.artifact_id);
  expect(first.occurrence_id).not.toBe(selected.occurrence_id);
  expect(opaque?.format_metadata).toMatchObject({
    nested_swf_signature: null,
  });
  const offset = fws.indexOf(child, fws.indexOf(child) + child.length);
  expect(selected.format_metadata).toMatchObject({
    character_id: 7,
    symbol_names: ["Example.Child"],
    nested_swf_signature: "FWS",
    normalized_payload_offset: offset,
  });
  expect(selected.source_location).toBeNull();
  expect(plain.occurrences[3]?.source_location).toEqual({
    offset,
    length: child.length,
  });
});
