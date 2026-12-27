import { observedFileInventoryEvidence } from "../../tests/fixtures/artifactComparisonInventory.js";
import { buffer } from "node:stream/consumers";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import {
  dfuseFile,
  type DfuSeFixture,
} from "../domain/firmware/dfuse.fixture.js";
import { compareArtifacts } from "../domain/artifactComparison.js";
import { artifactInventoryResultSchema } from "../domain/artifactGraph.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

import { DfuSeArtifactReader } from "./DfuSeArtifactReader.js";

const FIRMWARE: DfuSeFixture = {
  targets: [
    {
      alternateSetting: 0,
      name: "Internal Flash",
      elements: [
        { address: 0x0800_0000, data: [1, 2, 3, 4] },
        { address: 0x0800_4000, data: [5, 6] },
      ],
    },
    {
      alternateSetting: 1,
      elements: [{ address: 0x1fff_c000, data: [0xaa, 0x55] }],
    },
  ],
};

const writeImage = (name: string, bytes: Uint8Array): Promise<string> =>
  createTestTempFile("rea-dfuse-", name, bytes);

it("inventories one region per element with its file range and target facts", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage("firmware.dfu", dfuseFile(FIRMWARE)),
  );
  expect(snapshot.manifest.root_format).toBe("dfuse");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.integrity_contradictions).toEqual([]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    artifact_kind: "container",
    hash_status: "verified",
    format_metadata: { kind: "dfuse", target_count: 2, element_count: 3 },
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.source_location,
        row.format_metadata,
      ]),
  ).toEqual([
    [
      "target-0/element-0-0x08000000-0x08000003.bin",
      { offset: 293, length: 4 },
      {
        kind: "dfuse-element",
        target_index: 0,
        alternate_setting: 0,
        target_name: "Internal Flash",
        element_index: 0,
        start_address: 0x0800_0000,
        end_address: 0x0800_0003,
        length: 4,
      },
    ],
    [
      "target-0/element-1-0x08004000-0x08004001.bin",
      { offset: 305, length: 2 },
      {
        kind: "dfuse-element",
        target_index: 0,
        alternate_setting: 0,
        target_name: "Internal Flash",
        element_index: 1,
        start_address: 0x0800_4000,
        end_address: 0x0800_4001,
        length: 2,
      },
    ],
    [
      "target-1/element-0-0x1fffc000-0x1fffc001.bin",
      { offset: 589, length: 2 },
      {
        kind: "dfuse-element",
        target_index: 1,
        alternate_setting: 1,
        target_name: null,
        element_index: 0,
        start_address: 0x1fff_c000,
        end_address: 0x1fff_c001,
        length: 2,
      },
    ],
  ]);
});

it("rejects a decoded member whose source changes after opening", async () => {
  const path = await writeImage("changing.dfu", dfuseFile(FIRMWARE));
  const reader = closedAfterTest(new DfuSeArtifactReader(path));
  const entries = [];
  for await (const entry of reader.entries()) entries.push(entry);
  const entry = entries[0]!;
  expect(
    (await buffer(await reader.open(entry))).equals(Buffer.from([1, 2, 3, 4])),
  ).toBe(true);

  const stream = await reader.open(entry);
  await appendFile(path, Buffer.from([0]));
  await expect(buffer(stream)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "container-identity",
  });
});

it("extracts elements and carries a root contradiction into the extraction", async () => {
  const directory = await createTestTempDirectory("rea-dfuse-extract-");
  const path = join(directory, "firmware.dfu");
  await writeFile(path, dfuseFile({ ...FIRMWARE, crc: 0 }));
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const extracted = await extractArtifact({
    inputPath: path,
    inputFormat: "dfuse",
    outputRoot: join(directory, "out"),
    environment: process.env,
    integrityPolicy: "record-and-continue",
    resourceScope,
  });
  expect([
    ...(await readFile(
      join(
        extracted.output_root,
        "target-1/element-0-0x1fffc000-0x1fffc001.bin",
      ),
    )),
  ]).toEqual([0xaa, 0x55]);
  expect(extracted.artifacts).toHaveLength(3);
  expect(extracted.integrity_contradictions).toEqual([
    expect.objectContaining({ logical_path: ".", algorithm: "dfu-crc32" }),
  ]);
  expect(extracted.limitations).toContainEqual(
    expect.stringMatching(/container.*integrity.*observed-untrusted/iu),
  );
  expect(extracted.limitations.join("\n")).not.toContain(
    "extracted file(s) contradict",
  );
});

it("requires a valid suffix for full-length DfuSe files, including inside a directory", async () => {
  const directory = await createTestTempDirectory("rea-dfuse-nested-");
  await mkdir(join(directory, "updates"));
  const bytes = dfuseFile(FIRMWARE);
  await writeFile(join(directory, "updates", "image.bin"), bytes);
  await writeFile(
    join(directory, "updates", "no-suffix.dfu"),
    bytes.subarray(0, bytes.length - 16),
  );
  const snapshot = await scanCanonicalArtifactInventory(directory);
  expect(
    snapshot.occurrences
      .filter((row) => row.entry_kind === "file")
      .map((row) => [row.logical_path, row.artifact_kind, row.artifact_format]),
  ).toEqual([
    ["updates/image.bin", "container", "dfuse"],
    ["updates/no-suffix.dfu", "resource", "file"],
  ]);
});

it("reads the suffix of a DfuSe root longer than the classification prefix", async () => {
  const large = dfuseFile({
    targets: [
      {
        alternateSetting: 0,
        elements: [
          { address: 0x0800_0000, data: new Uint8Array(20_000).fill(0x5a) },
        ],
      },
    ],
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage("large.dfu", large),
  );
  expect(snapshot.manifest.root_format).toBe("dfuse");
  expect(
    snapshot.occurrences.find((row) => row.logical_path !== ".")
      ?.source_location,
  ).toEqual({ offset: 293, length: 20_000 });
  const unsuffixed = await scanCanonicalArtifactInventory(
    await writeImage(
      "large-no-suffix.dfu",
      large.subarray(0, large.length - 1),
    ),
  );
  expect(unsuffixed.manifest.root_format).toBe("file");
});

it("compares an element's target memory, not only its bytes and path", async () => {
  const evidence = async (alternateSetting: number, name: string) => {
    const inventory = artifactInventoryResultSchema.parse(
      await scanCanonicalArtifactInventory(
        await writeImage(
          "firmware.dfu",
          dfuseFile({
            targets: [
              {
                alternateSetting,
                name,
                elements: [{ address: 0x0800_0000, data: [1, 2, 3, 4] }],
              },
            ],
          }),
        ),
      ),
    );
    return observedFileInventoryEvidence(inventory, "firmware.dfu", "dfuse");
  };
  const left = await evidence(0, "Internal Flash");
  const path = "target-0/element-0-0x08000000-0x08000003.bin";
  for (const right of [
    await evidence(1, "Internal Flash"),
    await evidence(0, "Option Bytes"),
  ])
    expect(
      compareArtifacts(left, right).changes.find(
        (change) => change.logical_path === path,
      ),
    ).toMatchObject({ classification: "changed", dimensions: ["metadata"] });
  expect(
    compareArtifacts(left, await evidence(0, "Internal Flash")).changes,
  ).toEqual([]);
});

it.each([5, 6, 26])(
  "reports a cut DfuSe image through extraction at %i bytes",
  async (availableBytes) => {
    const directory = await createTestTempDirectory("rea-dfuse-short-");
    const path = join(directory, "firmware");
    await writeFile(path, dfuseFile(FIRMWARE).subarray(0, availableBytes));
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "dfuse" },
    });
    const resourceScope = closedAfterTest(new ArtifactResourceScope());
    await expect(
      extractArtifact({
        inputPath: path,
        inputFormat: "dfuse",
        outputRoot: join(directory, "out"),
        environment: process.env,
        integrityPolicy: "record-and-continue",
        resourceScope,
      }),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "dfuse",
        extent: { availableBytes, requiredBytes: 27 },
      },
    });
  },
);

it.each([27, 30, 100, 280])(
  "reports a DfuSe image cut before its declared extent at %i bytes as truncated",
  async (availableBytes) => {
    const directory = await createTestTempDirectory("rea-dfuse-cut-");
    const path = join(directory, "firmware");
    const bytes = dfuseFile(FIRMWARE);
    await writeFile(path, bytes.subarray(0, availableBytes));
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "dfuse" },
    });
    await expect(
      readArtifactEntries(new DfuSeArtifactReader(path)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "dfuse",
        extent: {
          availableBytes,
          requiredBytes: bytes.readUInt32LE(6),
        },
      },
    });
  },
);

it("preserves the offending DfuSe element size offset through extraction", async () => {
  const directory = await createTestTempDirectory("rea-dfuse-malformed-");
  const inputPath = join(directory, "firmware.dfu");
  await writeFile(
    inputPath,
    dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          elements: [{ address: 0, data: [1, 2], declaredSize: 3 }],
        },
      ],
    }),
  );
  await expect(
    extractArtifact({
      inputPath,
      inputFormat: "dfuse",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "record-and-continue",
      resourceScope: closedAfterTest(new ArtifactResourceScope()),
    }),
  ).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "dfuse", offset: 289 },
  });
});

it("keeps a short DfuSe file with a wrong version outside automatic recognition", async () => {
  const path = await writeImage(
    "invalid.dfu",
    Buffer.from([0x44, 0x66, 0x75, 0x53, 0x65, 2]),
  );
  const target = await parseBinaryTarget(path);
  if (target.ok) expect(target.value.format).not.toBe("dfuse");
  await expect(
    readArtifactEntries(new DfuSeArtifactReader(path)),
  ).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "dfuse", offset: 0 },
  });
});
it("locates bytes after a DfuSe target name without changing the name or CRC", async () => {
  const bytes = dfuseFile({
    targets: [
      {
        alternateSetting: 0,
        name: "name\0A\0B",
        elements: [{ address: 0x0800_0000, data: [1, 2, 3] }],
      },
    ],
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage("name.dfu", bytes),
  );
  expect(snapshot.integrity_contradictions).toEqual([]);
  expect(snapshot.occurrences[1]?.format_metadata).toMatchObject({
    target_name: "name",
  });
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "Nonzero data after a DfuSe target name terminator starts at file offset 27.",
  );
});
