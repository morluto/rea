import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";

import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../../../src/resources/ArtifactReader.js";
import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import {
  BLOCK_INTEGRITY_LIMITATION,
  readAsarListing,
} from "../../../src/artifacts/AsarListing.js";
import {
  asarHeaderBytes,
  nestedAsarHeader,
} from "../../fixtures/asarHeader.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { artifactOccurrenceAt } from "../../fixtures/artifactEvidence.js";
import { collectEntries } from "../../fixtures/artifactEntries.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { resolveAsarHeaderAdmission } from "../../../src/resources/index.js";

const archiveWith = async (bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-asar-listing-");
  const path = join(root, "app.asar");
  await writeFile(path, bytes);
  return path;
};

it("interrupts expanded listing admission between traversal batches", async () => {
  const controller = new AbortController();
  const reason = Object.freeze({ requested: "listing-stop" });
  const header = {
    files: Object.fromEntries(
      Array.from({ length: 4000 }, (_, index) => [
        `f${index}`,
        { size: 0, offset: "0" },
      ]),
    ),
  };
  const listing = readAsarListing(header, controller.signal);
  await setImmediate();
  controller.abort(reason);
  const error: unknown = await listing.catch((caught: unknown) => caught);
  expect(error).toMatchObject({ reason: "cancelled" });
  expect((error as { cause?: unknown }).cause).toBe(reason);
});

it("rejects path expansion before publishing any inventory, preserving the input", async () => {
  const bytes = nestedAsarHeader(64, "d".repeat(256), 4000);
  expect(bytes.length).toBeLessThan(150_000);
  const path = await archiveWith(bytes);
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "limit",
    admission: {
      kind: "asar-listing",
      maximumBytes: 67108864,
      source: "default",
    },
  });
  expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
});

it("recovers expanded listing admission independently of the unchanged header budget", async () => {
  const bytes = asarHeaderBytes(
    JSON.stringify({ files: { member: { size: 0, offset: "0" } } }),
  );
  const path = await archiveWith(bytes);
  const list = async (maximum: string) => {
    const reader = new AsarArtifactReader(path, {
      headerAdmission: resolveAsarHeaderAdmission({
        REA_ASAR_MAX_LISTING_BYTES: maximum,
      }),
    });
    try {
      const paths: string[] = [];
      for await (const entry of reader.entries()) paths.push(entry.path);
      return paths;
    } finally {
      await reader.close();
    }
  };
  await expect(list("128")).rejects.toMatchObject({
    reason: "limit",
    admission: { kind: "asar-listing", maximumBytes: 128, source: "setting" },
  });
  expect(await list("1024")).toEqual(["member"]);
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

it("reads deeply nested packed metadata without recursive listing or member lookup", async () => {
  const path = await archiveWith(nestedAsarHeader(3500, "d", 1));
  const reader = new AsarArtifactReader(path);
  try {
    let count = 0;
    let files = 0;
    for await (const entry of reader.entries()) {
      count++;
      if (entry.kind === "file") {
        files++;
        expect(entry.path).toBe(`${"d/".repeat(3500)}f0`);
        expect(
          Buffer.compare(
            await buffer(await reader.open(entry)),
            Buffer.alloc(0),
          ),
        ).toBe(0);
      }
    }
    expect(count).toBe(3501);
    expect(files).toBe(1);
  } finally {
    await reader.close();
  }
});

it.each(["..", ".", "", "a/../b", "a/b", "a\0b"])(
  "rejects raw ASAR component %j before host normalization can alias another entry",
  async (component) => {
    const json = JSON.stringify({
      files: { [component]: { size: 0, offset: "0" } },
    });
    await expect(
      inventoryArtifact(await archiveWith(asarHeaderBytes(json))),
    ).rejects.toMatchObject({ reason: "path" });
  },
);

const inArchive = (message: string, path: string) =>
  expect.stringMatching(
    new RegExp(
      `^${message.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} in .*[\\\\/]${basename(path).replace(".", "\\.")}$`,
      "u",
    ),
  );

it.each([
  [
    { size: 0, offset: 0 },
    'ASAR entry "app/main.js" metadata is malformed (offset)',
  ],
  [
    { size: 0, offset: "0", unpacked: "yes", executable: 1 },
    'ASAR entry "app/main.js" metadata is malformed (unpacked, executable)',
  ],
  ["entry", 'ASAR entry "app/main.js" metadata is malformed (entry)'],
  [{}, 'ASAR entry "app/main.js" has no directory, link or file metadata'],
])(
  "names the member whose metadata %j stops inventory",
  async (metadata, message) => {
    const json = JSON.stringify({
      files: { app: { files: { "main.js": metadata } } },
    });
    const path = await archiveWith(asarHeaderBytes(json));
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "malformed",
      message: inArchive(message, path),
    });
  },
);

it("names the rejected root fields", async () => {
  const path = await archiveWith(
    asarHeaderBytes(JSON.stringify({ files: {}, unpacked: "yes" })),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "malformed",
    message: inArchive("ASAR root metadata is malformed (unpacked)", path),
  });
});

it("bounds the quoted unsafe ASAR path component", async () => {
  const component = `${"a".repeat(300)}/x`;
  const json = JSON.stringify({
    files: { [component]: { size: 0, offset: "0" } },
  });
  const path = await archiveWith(asarHeaderBytes(json));
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "path",
    message: inArchive(
      `ASAR header has an unsafe path component under the archive root: ${JSON.stringify("a".repeat(256))}… (302 UTF-16 code units)`,
      path,
    ),
  });
});

it("bounds the quoted parent of an unsafe ASAR path component", async () => {
  const parent = "d".repeat(300);
  const json = JSON.stringify({
    files: { [parent]: { files: { "..": { size: 0, offset: "0" } } } },
  });
  const path = await archiveWith(asarHeaderBytes(json));
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "path",
    message: inArchive(
      `ASAR header has an unsafe path component under ${JSON.stringify("d".repeat(256))}… (300 UTF-16 code units): ".."`,
      path,
    ),
  });
});

it("orders raw names portably and retains prototype-named entries and links", async () => {
  const path = await archiveWith(
    asarHeaderBytes(
      '{"files":{"a0":{"size":0,"offset":"0"},"__proto__":{"size":0,"offset":"0"},"a":{"files":{"b":{"link":"a0"}}},"😀":{"size":0,"offset":"0"},"\uE000":{"size":0,"offset":"0"}}}',
    ),
  );
  const reader = new AsarArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries())
      entries.push([entry.path, entry.kind]);
    expect(entries).toEqual([
      ["__proto__", "file"],
      ["a", "directory"],
      ["a/b", "symlink"],
      ["a0", "file"],
      ["\uE000", "file"],
      ["😀", "file"],
    ]);
  } finally {
    await reader.close();
  }
});

it("preserves POSIX literal backslashes and rejects Windows component separators", async () => {
  const path = await archiveWith(
    asarHeaderBytes(
      JSON.stringify({ files: { "a\\b": { size: 0, offset: "0" } } }),
    ),
  );
  const reader = new AsarArtifactReader(path);
  try {
    const list = async () => {
      const entries = await collectEntries(reader);
      return entries;
    };
    if (process.platform === "win32") {
      await expect(list()).rejects.toMatchObject({ reason: "path" });
    } else {
      const entries = await list();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.path).toBe("a\\b");
      expect(
        Buffer.compare(
          await buffer(await reader.open(entries[0]!)),
          Buffer.alloc(0),
        ),
      ).toBe(0);
    }
  } finally {
    await reader.close();
  }
});

it("retains inventory facts for members with unreadable packed offsets", async () => {
  const digest = "a".repeat(64);
  const offsets = {
    absent: undefined,
    negative: "-1",
    padded: "01",
    unsafe: "9007199254740992",
  };
  const integrity = { algorithm: "SHA256", hash: digest };
  const files = Object.fromEntries(
    Object.entries(offsets).map(([name, offset]) => [
      name,
      { size: 0, offset, executable: true, integrity },
    ]),
  );
  const bytes = Buffer.concat([
    asarHeaderBytes(JSON.stringify({ files })),
    Buffer.from("x"),
  ]);
  const path = await archiveWith(bytes);
  const reader = new AsarArtifactReader(path);
  try {
    const seen: string[] = [];
    for await (const entry of reader.entries()) {
      seen.push(entry.path);
      expect(entry).toMatchObject({
        kind: "file",
        declaredSize: 0,
        executable: true,
        declaredIntegrity: { algorithm: "sha256", digest },
      });
      await expect(reader.open(entry)).rejects.toMatchObject({
        reason: "malformed",
        parseFailure: { kind: "malformed", format: "asar", field: "offset" },
      });
    }
    expect(seen).toEqual(Object.keys(offsets));
    expect((await readFile(path)).equals(bytes)).toBe(true);
  } finally {
    await reader.close();
  }
});

it.each([
  { name: "readable members", second: { size: 4, offset: "4" }, gap: false },
  {
    name: "a range past the end",
    second: { size: 8, offset: "4" },
    gap: true,
  },
  { name: "an invalid offset", second: { size: 4, offset: "04" }, gap: true },
  { name: "an unusable size", second: { size: "4", offset: "4" }, gap: true },
])("reports packed coverage with $name", async ({ second, gap }) => {
  const header = asarHeaderBytes(
    JSON.stringify({ files: { a: { size: 4, offset: "0" }, b: second } }),
  );
  const path = await archiveWith(
    Buffer.concat([header, Buffer.from("aaaabbbb")]),
  );
  const reader = new AsarArtifactReader(path);
  try {
    const coverage: ArtifactReaderTraversal[] = [];
    const paths: string[] = [];
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      paths.push(entry.path);
    expect(paths).toEqual(["a", "b"]);
    expect(coverage).toEqual([
      gap
        ? {
            status: "unknown",
            limitations: [
              `4 byte(s) in 1 range(s), the first at offset ${String(header.length + 4)}, lie after the ASAR header outside every readable packed member and were not exposed as entries.`,
              "1 packed ASAR member(s) could not be read because the declared offset is missing or invalid, the declared size is unreadable, or the declared range extends outside the archive.",
            ],
          }
        : { status: "complete", limitations: [] },
    ]);
  } finally {
    await reader.close();
  }
});

it.each([
  {
    name: "a non-numeric offset",
    ghost: { size: 5, offset: "bogus" },
    limitation:
      'ASAR entry declares offset "bogus", which is not a non-negative safe integer.',
    openError: "ASAR entry declares an invalid offset: ghost.txt",
  },
  {
    name: "a missing offset",
    ghost: { size: 5 },
    limitation:
      "ASAR packed entry declares no offset; its bytes cannot be located in the archive.",
    openError: "ASAR entry declares an invalid offset: ghost.txt",
  },
  {
    name: "an out-of-range offset",
    ghost: { size: 5, offset: "999" },
    limitation: undefined,
    openError: "ASAR entry range is outside its container: ghost.txt",
  },
  {
    name: "an unreadable size",
    ghost: { size: "5", offset: "0" },
    limitation:
      'ASAR entry declares size "5", which is not a non-negative safe integer.',
    openError: "ASAR entry declares no readable size: ghost.txt",
  },
])(
  "reports unknown coverage for a packed member with $name even when readable members claim every byte",
  async ({ ghost, limitation, openError }) => {
    const path = await archiveWith(
      Buffer.concat([
        asarHeaderBytes(
          JSON.stringify({
            files: {
              "good.txt": { size: 4, offset: "0" },
              "ghost.txt": ghost,
            },
          }),
        ),
        Buffer.from("GOOD"),
      ]),
    );
    const reader = new AsarArtifactReader(path);
    try {
      const coverage: ArtifactReaderTraversal[] = [];
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries(undefined, {
        onCoverage: (value) => coverage.push(value),
      }))
        entries.push(entry);
      expect(
        entries.map(({ path: entryPath, limitations }) => ({
          path: entryPath,
          limitations,
        })),
      ).toEqual([
        {
          path: "ghost.txt",
          limitations: limitation === undefined ? [] : [limitation],
        },
        { path: "good.txt", limitations: [] },
      ]);
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            "1 packed ASAR member(s) could not be read because the declared offset is missing or invalid, the declared size is unreadable, or the declared range extends outside the archive.",
          ],
        },
      ]);
      const ghostEntry = entries[0];
      if (ghostEntry === undefined) throw new Error("ghost entry missing");
      await expect(reader.open(ghostEntry)).rejects.toThrow(openError);
    } finally {
      await reader.close();
    }
  },
);

it("does not flag an unpacked member without a packed offset", async () => {
  const path = await archiveWith(
    Buffer.concat([
      asarHeaderBytes(
        JSON.stringify({
          files: {
            "good.txt": { size: 4, offset: "0" },
            "side.txt": { size: 4, unpacked: true },
          },
        }),
      ),
      Buffer.from("GOOD"),
    ]),
  );
  await mkdir(`${path}.unpacked`);
  await writeFile(join(`${path}.unpacked`, "side.txt"), "SIDE");
  const reader = new AsarArtifactReader(path);
  try {
    const coverage: ArtifactReaderTraversal[] = [];
    const contents = new Map<string, string>();
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    })) {
      expect(entry.limitations).toEqual([]);
      contents.set(
        entry.path,
        (await buffer(await reader.open(entry))).toString("utf8"),
      );
    }
    expect(Object.fromEntries(contents)).toEqual({
      "good.txt": "GOOD",
      "side.txt": "SIDE",
    });
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
  } finally {
    await reader.close();
  }
});

const invalidSize = (declared: string) =>
  `ASAR entry declares ${declared}, which is not a non-negative safe integer.`;
const unretainedSize =
  "ASAR entry declares a numeric size outside the safe-integer range; its exact source value was not retained.";

const invalidSizes = [
  ["-1000", invalidSize("size -1000")],
  ["1.5", invalidSize("size 1.5")],
  [
    "1.0000000000000000001",
    'ASAR entry declares numeric size "1.0000000000000000001", which does not exactly represent a non-negative safe integer.',
  ],
  [
    "1e-1000",
    'ASAR entry declares numeric size "1e-1000", which does not exactly represent a non-negative safe integer.',
  ],
  ['"12"', invalidSize('size "12"')],
  ["null", invalidSize("a null size")],
  ["true", invalidSize("a boolean size")],
  ["{}", invalidSize("an object size")],
  ["[]", invalidSize("an array size")],
  [
    JSON.stringify("9".repeat(300)),
    invalidSize(
      `size ${JSON.stringify("9".repeat(256))}… (300 UTF-16 code units)`,
    ),
  ],
  ["9007199254740992", unretainedSize],
  ["9007199254740993", unretainedSize],
  ["1e400", unretainedSize],
  ["-1e400", unretainedSize],
] as const;

it("keeps invalid ASAR sizes unavailable while reading valid packed siblings", async () => {
  const empty = createHash("sha256").update("").digest("hex");
  const payload = Buffer.from("console.log(1);\n");
  const digest = createHash("sha256").update(payload).digest("hex");
  const variants = invalidSizes.map(([size, limitation], index) => ({
    name: size === "-1000" ? ".codesign" : `size-${index}.bin`,
    size,
    limitation,
  }));
  const invalidFiles = variants.map(
    ({ name, size }) =>
      `${JSON.stringify(name)}:{"size":${size},"offset":"0","integrity":{"algorithm":"SHA256","hash":"${empty}"}}`,
  );
  const validFiles = [
    `"main.js":{"size":${payload.length},"offset":"0","integrity":{"algorithm":"SHA256","hash":"${digest}"}}`,
    `"exponent":{"size":10e-1,"offset":"${payload.length}"}`,
    `"fraction":{"size":1.0000000000000000000,"offset":"${payload.length + 1}"}`,
  ];
  const bytes = Buffer.concat([
    asarHeaderBytes(
      `{"files":{${[...invalidFiles, ...validFiles].join(",")}}}`,
    ),
    payload,
    Buffer.from("xy"),
  ]);
  const path = await archiveWith(bytes);
  const reader = new AsarArtifactReader(path);
  try {
    const entries = new Map<string, ArtifactEntry>();
    for await (const entry of reader.entries()) entries.set(entry.path, entry);
    for (const { name, size, limitation } of variants) {
      const entry = entries.get(name);
      expect(entry, size).toMatchObject({
        kind: "file",
        declaredSize: null,
        declaredIntegrity: { algorithm: "sha256", digest: empty },
        limitations: [limitation],
      });
      await expect(reader.open(entry!), size).rejects.toMatchObject({
        reason: "unavailable",
        message: `ASAR entry declares no readable size: ${name}`,
      });
    }
    for (const [name, content] of [
      ["main.js", payload],
      ["exponent", Buffer.from("x")],
      ["fraction", Buffer.from("y")],
    ] as const) {
      const entry = entries.get(name);
      expect(entry?.declaredSize, name).toBe(content.length);
      expect(
        (await buffer(await reader.open(entry!))).equals(content),
        name,
      ).toBe(true);
    }
  } finally {
    await reader.close();
  }
  const inventory = await inventoryArtifact(path);
  const occurrence = (name: string) =>
    inventory.occurrences.find((row) => row.logical_path === name);
  for (const { name, size, limitation } of variants) {
    expect(occurrence(name), size).toMatchObject({
      artifact_id: null,
      declared_size: null,
      hash_status: "unavailable",
      limitations: [
        limitation,
        "ASAR packed entry bytes were not read because its declared size cannot bound them; no content hash or child artifact was produced.",
      ],
    });
  }
  expect(occurrence("main.js")?.hash_status).toBe("verified");
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

it("reads unpacked members and lists directories whose declared size is invalid", async () => {
  const payload = Buffer.from("native");
  const digest = createHash("sha256").update(payload).digest("hex");
  const bytes = asarHeaderBytes(
    JSON.stringify({
      files: {
        companion: {
          size: -1,
          unpacked: true,
          integrity: { algorithm: "SHA256", hash: digest },
        },
        folder: { size: -1, files: { child: { size: 0, offset: "0" } } },
      },
    }),
  );
  const path = await archiveWith(bytes);
  await mkdir(`${path}.unpacked`);
  await writeFile(join(`${path}.unpacked`, "companion"), payload);
  const limitation =
    "ASAR entry declares size -1, which is not a non-negative safe integer.";
  const inventory = await inventoryArtifact(path);
  const occurrence = (name: string) =>
    inventory.occurrences.find((row) => row.logical_path === name);
  expect(occurrence("companion")).toMatchObject({
    declared_size: null,
    unpacked: true,
    hash_status: "verified",
    limitations: [limitation],
  });
  expect(occurrence("companion")?.artifact_id).not.toBeNull();
  expect(occurrence("folder")).toMatchObject({
    entry_kind: "directory",
    declared_size: null,
    limitations: [limitation],
  });
  expect(occurrence("folder/child")?.hash_status).toBe("verified");
});

it("preserves directory and link priority with unrecognized integrity declarations", async () => {
  const bytes = asarHeaderBytes(
    JSON.stringify({
      files: {
        directory: {
          files: {},
          link: "target",
          size: 3,
          integrity: { algorithm: "SHA512", hash: "source-digest" },
        },
        link: {
          link: "target",
          size: 4,
          offset: "invalid",
          integrity: { algorithm: "SHA256", hash: "INVALID" },
        },
      },
    }),
  );
  const path = await archiveWith(bytes);
  const reader = new AsarArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    expect(entries).toMatchObject([
      {
        path: "directory",
        kind: "directory",
        declaredSize: 3,
        declaredIntegrity: null,
        limitations: [
          expect.stringContaining(
            '"algorithm":"SHA512","hash":"source-digest"',
          ),
        ],
      },
      {
        path: "link",
        kind: "symlink",
        declaredSize: 4,
        declaredIntegrity: null,
        limitations: [
          expect.stringContaining('"algorithm":"SHA256","hash":"INVALID"'),
          "ASAR symlink target was not followed or disclosed.",
        ],
      },
    ]);
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  } finally {
    await reader.close();
  }
});

it("retains uninterpreted integrity declarations through packed and unpacked inventory and extraction", async () => {
  const payload = Buffer.from("observed content");
  const digest = createHash("sha256").update(payload).digest("hex");
  const unsupported = { algorithm: "SHA512", hash: 'source"\\\u0000\n雪' };
  const invalid = { algorithm: "SHA256", hash: "INVALID" };
  const metadata = { size: payload.length, offset: "0" };
  const bytes = Buffer.concat([
    asarHeaderBytes(
      JSON.stringify({
        files: {
          absent: metadata,
          valid: {
            ...metadata,
            integrity: { algorithm: "SHA256", hash: digest },
          },
          validBlocks: {
            ...metadata,
            integrity: {
              algorithm: "SHA256",
              hash: digest,
              blockSize: 4 * 1024 * 1024,
              blocks: [digest],
            },
          },
          uncheckedBlocks: {
            ...metadata,
            integrity: {
              algorithm: "SHA256",
              hash: digest,
              blockSize: 0,
              blocks: ["source-invalid-block-hash"],
            },
          },
          unsupported: { ...metadata, integrity: unsupported },
          invalid: { ...metadata, integrity: invalid },
          companion: {
            size: payload.length,
            unpacked: true,
            integrity: unsupported,
          },
        },
      }),
    ),
    payload,
  ]);
  const path = await archiveWith(bytes);
  await mkdir(`${path}.unpacked`);
  await writeFile(join(`${path}.unpacked`, "companion"), payload);
  const inventory = await inventoryArtifact(path);
  const occurrence = (name: string) => artifactOccurrenceAt(inventory, name);
  expect(occurrence("absent").declared_integrity).toBeUndefined();
  expect(occurrence("absent").limitations).toEqual([]);
  expect(occurrence("valid").declared_integrity).toEqual({
    algorithm: "sha256",
    digest,
  });
  expect(occurrence("valid").limitations).toEqual([]);
  for (const name of ["validBlocks", "uncheckedBlocks"]) {
    const row = occurrence(name);
    expect(row.declared_integrity).toEqual({ algorithm: "sha256", digest });
    expect(row.hash_status).toBe("verified");
    expect(row.limitations).toEqual([BLOCK_INTEGRITY_LIMITATION]);
  }
  for (const [name, declaration, reason] of [
    ["unsupported", unsupported, "unsupported algorithm"],
    ["invalid", invalid, "invalid digest representation"],
    ["companion", unsupported, "unsupported algorithm"],
  ] as const) {
    const row = occurrence(name);
    expect(row.hash_status).toBe("verified");
    expect(row.declared_integrity).toBeUndefined();
    expect(row.limitations).toEqual([expect.stringContaining(reason)]);
    expect(row.limitations[0]).toContain(JSON.stringify(declaration));
  }
  expect(inventory.integrity_contradictions).toEqual([]);
  for (const integrityPolicy of ["fail", "record-and-continue"] as const) {
    const resources = new ArtifactResourceScope();
    const outputRoot = `${path}.${integrityPolicy}`;
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "asar",
        outputRoot,
        environment: {},
        integrityPolicy,
        resourceScope: resources,
      });
      expect(extracted.integrity_contradictions).toEqual([]);
      for (const name of [
        "unsupported",
        "invalid",
        "companion",
        "validBlocks",
        "uncheckedBlocks",
      ]) {
        expect((await readFile(join(outputRoot, name))).equals(payload)).toBe(
          true,
        );
        expect(
          extracted.artifacts.find(
            ({ relative_path }) => relative_path === name,
          )?.limitations,
        ).toContain(occurrence(name).limitations[0]);
      }
    } finally {
      await resources.close();
    }
  }
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

it.each([
  { blockSize: 4 * 1024 * 1024 },
  { blocks: ["source-block"] },
  { blockSize: "uninterpreted source", blocks: { uninterpreted: true } },
])(
  "reports block declaration scope without reinterpreting partial or malformed source fields: %j",
  async (blockFields) => {
    const entries = await readAsarListing({
      files: {
        member: {
          size: 0,
          offset: "0",
          integrity: {
            algorithm: "SHA256",
            hash: "a".repeat(64),
            ...blockFields,
          },
        },
      },
    });
    expect(entries[0]?.declaredIntegrity).toEqual({
      algorithm: "sha256",
      digest: "a".repeat(64),
    });
    expect(entries[0]?.limitations).toEqual([BLOCK_INTEGRITY_LIMITATION]);
  },
);

it("admits escaped integrity source retention before formatting its limitation", async () => {
  await expect(
    readAsarListing({
      files: {
        member: {
          size: 0,
          offset: "0",
          integrity: { algorithm: "SHA512", hash: "\u0000".repeat(6_000_000) },
        },
      },
    }),
  ).rejects.toMatchObject({
    reason: "limit",
    admission: {
      kind: "asar-listing",
      maximumBytes: 67108864,
      source: "default",
    },
  });
});
