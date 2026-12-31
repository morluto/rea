import { createDeferred } from "../../tests/fixtures/deferred.js";
import { expectPreAdmissionCancellation } from "../../tests/fixtures/artifactReaderLifecycle.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { ESP_IMAGE_LIMITATIONS } from "../domain/firmware/espImageFacts.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { ArtifactProvider } from "./ArtifactProvider.js";
import { createTestBinarySession } from "../../tests/fixtures/binarySession.js";
import { EspImageArtifactReader } from "./EspImageArtifactReader.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import * as espImageDecoding from "../domain/firmware/espImage.js";
import {
  TWO_OTA_PARTITIONS,
  flashImage,
  partitionTable,
} from "../domain/firmware/espFlash.fixture.js";
import {
  ESP32C3_APP_SEGMENTS,
  ESP32C3_BOOTLOADER_SEGMENTS,
  ESP8266_SEGMENTS,
  appDescriptor,
  esp8266Image,
  esp8266ImageOf,
  espImage,
  pattern,
  signedEspImage,
} from "../../tests/fixtures/espImage.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";

const APP = espImage({ segments: ESP32C3_APP_SEGMENTS });
const SIGNED = signedEspImage(APP, ["rsa", null, "ecdsa-p256"]);

const writeImage = async (bytes: Uint8Array, name = "app.bin") => {
  const path = join(await createTestTempDirectory("rea-esp-image-"), name);
  await writeFile(path, bytes);
  return path;
};

it("inventories segments and signature blocks with root and entry facts", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage(SIGNED),
  );
  expect(snapshot.manifest.root_format).toBe("esp-image");
  expect(snapshot.coverage).toEqual({
    scope: "container-entries",
    status: "complete",
  });
  expect(snapshot.limitations).toEqual([ESP_IMAGE_LIMITATIONS.inventoryScope]);
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    artifact_kind: "container",
    artifact_format: "esp-image",
    format_metadata: {
      kind: "esp-image",
      descriptor: { kind: "app" },
      chip: { target: "esp32c3", isa: "riscv" },
      checksum: { status: "valid" },
      appended_sha256: { status: "valid" },
      signature_sector_offset: 4096,
      undescribed_trailing: [],
    },
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.declared_size,
        row.source_location,
        row.hash_status,
        row.format_metadata?.kind,
      ]),
  ).toEqual([
    [
      "segment-00.bin",
      288,
      { offset: 32, length: 288 },
      "verified",
      "esp-image-segment",
    ],
    [
      "segment-01.bin",
      16,
      { offset: 328, length: 16 },
      "verified",
      "esp-image-segment",
    ],
    [
      "segment-02.bin",
      32,
      { offset: 352, length: 32 },
      "verified",
      "esp-image-segment",
    ],
    [
      "segment-03.bin",
      64,
      { offset: 392, length: 64 },
      "verified",
      "esp-image-segment",
    ],
    [
      "signature-block-0.bin",
      1216,
      { offset: 4096, length: 1216 },
      "verified",
      "esp-image-signature-block",
    ],
    [
      "signature-block-2.bin",
      1216,
      { offset: 6528, length: 1216 },
      "verified",
      "esp-image-signature-block",
    ],
  ]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "segment-03.bin")
      ?.format_metadata,
  ).toEqual({
    kind: "esp-image-segment",
    index: 3,
    load_addr: 0x4200_0020,
    data_len: 64,
    header_offset: 384,
    classification: "mapped",
  });
});

it("keeps ESP image segments in inventory when reserved bytes are nonzero", async () => {
  const bytes = espImage({
    segments: ESP32C3_APP_SEGMENTS,
    hashAppended: false,
  });
  bytes[20] = 1;
  bytes[22] = 2;
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage(bytes),
  );
  expect(snapshot.manifest.root_format).toBe("esp-image");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "The first nonzero reserved byte in the ESP image header is at file offset 0x14.",
  );
  expect(snapshot.occurrences).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        logical_path: ".",
        format_metadata: expect.objectContaining({
          header: expect.objectContaining({ reserved: "00010002" }),
        }),
      }),
      expect.objectContaining({
        logical_path: "segment-02.bin",
        source_location: { offset: 352, length: 32 },
      }),
    ]),
  );
});

it("reports an image coverage unknown when its chip is outside the table", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await writeImage(
      espImage({ chipId: 0x1f, segments: ESP32C3_APP_SEGMENTS }),
    ),
  );
  expect(snapshot.coverage).toEqual({
    scope: "container-entries",
    status: "unknown",
  });
  expect(snapshot.limitations).toEqual([
    ESP_IMAGE_LIMITATIONS.inventoryScope,
    ESP_IMAGE_LIMITATIONS.unknownChip(0x1f),
  ]);
});

it("reports truncation and undescribed trailing bytes as coverage", async () => {
  const bytes = APP.subarray(0, 360);
  const truncated = await scanCanonicalArtifactInventory(
    await writeImage(bytes),
  );
  expect(truncated.manifest.root_format).toBe("esp-image");
  expect(truncated.coverage.status).toBe("unknown");
  expect(truncated.limitations).toContain(ESP_IMAGE_LIMITATIONS.inventoryScope);
  expect(truncated.limitations).toContain(
    ESP_IMAGE_LIMITATIONS.truncatedSegment(2, 32, 352, 8),
  );
  const segment = truncated.occurrences.find(
    (row) => row.logical_path === "segment-02.bin",
  );
  expect(segment).toMatchObject({
    declared_size: 8,
    limitations: [ESP_IMAGE_LIMITATIONS.segmentEntryTruncated(2, 32, 8)],
    source_location: { offset: 352, length: 8 },
    format_metadata: {
      kind: "esp-image-segment",
      index: 2,
      header_offset: 344,
      data_len: 32,
    },
  });
  const extended = await scanCanonicalArtifactInventory(
    await writeImage(Buffer.concat([APP, Buffer.from("trailing data")])),
  );
  expect(extended.coverage.status).toBe("unknown");
  expect(
    extended.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    undescribed_trailing: [{ offset: APP.length, length: 13 }],
  });
});

it("extracts both segments that declare overlapping addresses", async () => {
  const segments = [
    { address: 0x3ffb_0200, data: Buffer.alloc(12, 7) },
    { address: 0x3ffb_0208, data: Buffer.alloc(8, 8) },
  ];
  const inputPath = await writeImage(espImage({ chipId: 0, segments }));
  const overlap = ESP_IMAGE_LIMITATIONS.addressOverlap(0, 1, 0x3ffb_0208);
  const inventory = await scanCanonicalArtifactInventory(inputPath);
  expect(inventory.coverage.status).toBe("complete");
  expect(inventory.limitations).toContain(overlap);
  const extracted = await extractArtifact({
    inputPath,
    inputFormat: "esp-image",
    outputRoot: `${inputPath}.out`,
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope: closedAfterTest(new ArtifactResourceScope()),
  });
  expect(extracted.limitations).toContain(overlap);
  for (const [index, { data }] of segments.entries()) {
    const file = join(extracted.output_root, `segment-0${String(index)}.bin`);
    expect((await readFile(file)).equals(data)).toBe(true);
  }
});

it("extracts exact segment and signature bytes inside the output directory", async () => {
  const directory = await createTestTempDirectory("rea-esp-extract-");
  const path = join(directory, "signed.bin");
  await writeFile(path, SIGNED);
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const extracted = await extractArtifact({
    inputPath: path,
    inputFormat: "esp-image",
    outputRoot: join(directory, "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope,
  });
  expect(extracted.containment_verified).toBe(true);
  expect(extracted.artifacts.map((row) => row.relative_path).sort()).toEqual([
    "segment-00.bin",
    "segment-01.bin",
    "segment-02.bin",
    "segment-03.bin",
    "signature-block-0.bin",
    "signature-block-2.bin",
  ]);
  for (const [name, offset, length] of [
    ["segment-00.bin", 32, 288],
    ["segment-03.bin", 392, 64],
    ["signature-block-0.bin", 4096, 1216],
    ["signature-block-2.bin", 6528, 1216],
  ] as const)
    expect(
      Buffer.compare(
        await readFile(join(extracted.output_root, name)),
        SIGNED.subarray(offset, offset + length),
      ),
    ).toBe(0);
});

const rootMetadata = async (bytes: Uint8Array) =>
  (
    await scanCanonicalArtifactInventory(await writeImage(bytes))
  ).occurrences.find((row) => row.logical_path === ".")?.format_metadata;
const bootloaderOf = (chipId: number) =>
  espImage({ segments: ESP32C3_BOOTLOADER_SEGMENTS, chipId });
const TABLE = partitionTable(TWO_OTA_PARTITIONS);

it("says when an image is the bootloader of a flash dump read from a later address", async () => {
  for (const [chipId, flashOffset] of [
    [0x0000, 0x1000],
    [0x0017, 0x2000],
  ] as const) {
    const tableFileOffset = 0x8000 - flashOffset;
    expect(
      await rootMetadata(
        flashImage(0x8000, [
          { at: 0, bytes: bootloaderOf(chipId) },
          { at: tableFileOffset, bytes: TABLE },
        ]),
      ),
    ).toMatchObject({
      flash_dump: {
        flash_offset: flashOffset,
        table_file_offset: tableFileOffset,
      },
    });
  }
});

it("reads no flash dump without a table after a bootloader", async () => {
  const esp32 = bootloaderOf(0x0000);
  const data = Buffer.alloc(0x7400);
  TABLE.copy(data, 0x7000 - 0x20);
  const spanning = espImage({
    segments: [{ address: 0x3ffe_0000, data }],
    chipId: 0x0000,
  });
  for (const bytes of [
    esp32,
    flashImage(0x8000, [
      { at: 0, bytes: esp32 },
      {
        at: 0x7000,
        bytes: Buffer.concat([TABLE.subarray(0, 32), pattern(32, 9)]),
      },
    ]),
    flashImage(0x8000, [
      { at: 0, bytes: espImage({ segments: ESP32C3_APP_SEGMENTS, chipId: 0 }) },
      { at: 0x7000, bytes: TABLE },
    ]),
    spanning,
  ])
    expect(await rootMetadata(bytes)).toMatchObject({ flash_dump: null });
});

it("suggests a build comparison or a flash reopen only where the image supports it", async () => {
  const appWith = (elfSha256?: string) =>
    espImage({
      segments: [
        {
          address: 0x3c00_0020,
          data: appDescriptor(elfSha256 === undefined ? {} : { elfSha256 }),
        },
      ],
    });
  const build = {
    operation: "inspect_artifact",
    rationale: expect.stringMatching(/ELF.*path.*app_elf_sha256/u),
  };
  const reopen = {
    operation: "open_binary",
    rationale: expect.stringMatching(
      /esp-flash-image.*flash_offset 0x1000.*file offset 0x7000/u,
    ),
  };
  for (const [bytes, probes] of [
    [appWith(), [build]],
    [appWith().subarray(0, 32 + 175), []],
    [appWith("00".repeat(32)), []],
    [bootloaderOf(5), []],
    [
      flashImage(0x8000, [
        { at: 0, bytes: bootloaderOf(0) },
        { at: 0x7000, bytes: TABLE },
      ]),
      [reopen],
    ],
  ] as const) {
    const session = closedAfterTest(
      createTestBinarySession(new ArtifactProvider({})),
    );
    expect((await session.open(await writeImage(bytes))).ok).toBe(true);
    expect(await session.execute("inspect_artifact", {})).toMatchObject({
      ok: true,
      value: { result: { next_probes: probes } },
    });
  }
});

it("refuses an ESP8266 image with its specific reason", async () => {
  const reader = closedAfterTest(
    new EspImageArtifactReader(await writeImage(esp8266Image(), "esp8266.bin")),
  );
  await expect(collectEntries(reader)).rejects.toMatchObject({
    reason: "unavailable",
    message: espImageDecoding.ESP8266_REFUSAL,
  });
});

const ESP8266_DUMP = Buffer.concat([
  esp8266ImageOf({ segments: ESP8266_SEGMENTS }),
  Buffer.alloc(16, 0xff),
  pattern(16, 3),
]);

it("inventories an ESP8266 image only when the caller names the chip", async () => {
  const path = await writeImage(ESP8266_DUMP, "esp8266.bin");
  const snapshot = await scanCanonicalArtifactInventory(path, {
    selectedRootFormat: "esp8266-image",
  });
  expect(snapshot.manifest.root_format).toBe("esp8266-image");
  expect(snapshot.coverage).toEqual({
    scope: "container-entries",
    status: "unknown",
  });
  expect(snapshot.limitations).toEqual(
    expect.arrayContaining([
      ESP_IMAGE_LIMITATIONS.esp8266InventoryScope,
      ESP_IMAGE_LIMITATIONS.esp8266UndescribedTrailing(16, 96),
    ]),
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    artifact_kind: "container",
    artifact_format: "esp8266-image",
    format_metadata: {
      kind: "esp8266-image",
      checksum: { status: "valid" },
      image_end: 80,
      undescribed_trailing: [{ offset: 96, length: 16 }],
    },
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [
        row.logical_path,
        row.source_location,
        row.hash_status,
        row.format_metadata,
      ]),
  ).toEqual([
    [
      "segment-00.bin",
      { offset: 16, length: 32 },
      "verified",
      {
        kind: "esp-image-segment",
        index: 0,
        load_addr: 0x4010_0000,
        data_len: 32,
        header_offset: 8,
        classification: "unknown",
      },
    ],
    [
      "segment-01.bin",
      { offset: 56, length: 16 },
      "verified",
      {
        kind: "esp-image-segment",
        index: 1,
        load_addr: 0x3ffe_8000,
        data_len: 16,
        header_offset: 48,
        classification: "unknown",
      },
    ],
  ]);
  const detected = await scanCanonicalArtifactInventory(path);
  expect(detected.manifest.root_format).not.toMatch(/^esp/u);
  expect(detected.occurrences).toHaveLength(1);
});

it("refuses a named ESP8266 image whose header does not admit one", async () => {
  await expect(
    scanCanonicalArtifactInventory(await writeImage(pattern(64, 0x5a)), {
      selectedRootFormat: "esp8266-image",
    }),
  ).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "esp8266-image" },
    message: expect.stringContaining("ESP8266 image header needs magic 0xe9"),
  });
  const v2 = Buffer.from(ESP8266_DUMP);
  v2[0] = 0xea;
  await expect(
    scanCanonicalArtifactInventory(await writeImage(v2), {
      selectedRootFormat: "esp8266-image",
    }),
  ).rejects.toMatchObject({ reason: "unavailable" });
});

it("reports an ESP image cut inside its header as truncated", async () => {
  await expect(
    scanCanonicalArtifactInventory(await writeImage(APP.subarray(0, 23))),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "esp-image",
      offset: 0,
      field: "header",
      extent: { availableBytes: 23, requiredBytes: 24 },
    },
  });
});

it("keeps a short x86 jump stub out of ESP inventory", async () => {
  const x86 = Buffer.from([
    0xe9, 0x06, 0, 0, 0, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0xc3,
  ]);
  const inventory = await scanCanonicalArtifactInventory(await writeImage(x86));
  expect(inventory.manifest.root_format).toBe("file");
});

it("reports a named ESP8266 image cut inside its header as truncated", async () => {
  const header = Buffer.alloc(7);
  header[0] = 0xe9;
  await expect(
    scanCanonicalArtifactInventory(await writeImage(header), {
      selectedRootFormat: "esp8266-image",
    }),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "esp8266-image",
      offset: 0,
      field: "header",
      extent: { availableBytes: 7, requiredBytes: 8 },
    },
  });
});

it("extracts byte-exact ESP8266 segments", async () => {
  const directory = await createTestTempDirectory("rea-esp8266-extract-");
  const path = join(directory, "esp8266.bin");
  await writeFile(path, ESP8266_DUMP);
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const extracted = await extractArtifact({
    inputPath: path,
    inputFormat: "esp8266-image",
    outputRoot: join(directory, "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope,
  });
  expect(extracted.containment_verified).toBe(true);
  expect(extracted.artifacts.map((row) => row.relative_path).sort()).toEqual([
    "segment-00.bin",
    "segment-01.bin",
  ]);
  for (const [name, offset, length] of [
    ["segment-00.bin", 16, 32],
    ["segment-01.bin", 56, 16],
  ] as const)
    expect(
      Buffer.compare(
        await readFile(join(extracted.output_root, name)),
        ESP8266_DUMP.subarray(offset, offset + length),
      ),
    ).toBe(0);
});

it("reads ESP8266 root metadata through the reader it names", async () => {
  const reader = closedAfterTest(
    new EspImageArtifactReader(
      await writeImage(ESP8266_DUMP, "esp8266.bin"),
      undefined,
      "esp8266-image",
    ),
  );
  expect(reader.format).toBe("esp8266-image");
  expect((await collectEntries(reader)).map((entry) => entry.path)).toEqual([
    "segment-00.bin",
    "segment-01.bin",
  ]);
  expect(reader.formatMetadata()).toMatchObject({
    kind: "esp8266-image",
    header: { segment_count: 2, entry_addr: 0x4010_0004 },
  });
});

it("rejects forged entries and changed carrier identity, then closes idempotently", async () => {
  const path = await writeImage(APP);
  const reader = closedAfterTest(new EspImageArtifactReader(path));
  const [entry] = await collectEntries(reader);
  if (entry === undefined) throw new Error("Missing segment");
  await expect(
    reader.open({ ...entry, declaredSize: 1 }),
  ).rejects.toMatchObject({ reason: "integrity" });
  await expect(reader.open({ ...entry, byteOffset: 0 })).rejects.toMatchObject({
    reason: "integrity",
  });
  await expect(
    reader.open({ ...entry, adapterKey: "esp-image:segment:9" }),
  ).rejects.toMatchObject({ reason: "integrity" });
  await writeFile(path, APP.subarray(0, 300));
  await expect(reader.open(entry)).rejects.toMatchObject({
    reason: "integrity",
  });
  await reader.close();
  await reader.close();
});

it("refuses to complete inventory closed after its final entry", async () => {
  const bytes = espImage({
    segments: [{ address: 0x4038_0000, data: Buffer.alloc(8, 0x61) }],
  });
  const reader = closedAfterTest(
    new EspImageArtifactReader(await writeImage(bytes)),
  );
  const entries = reader.entries()[Symbol.asyncIterator]();
  expect(await entries.next()).toMatchObject({
    done: false,
    value: { path: "segment-00.bin" },
  });
  await reader.close();
  await expect(entries.next()).rejects.toMatchObject({
    reason: "unavailable",
  });
});

it("honors cancellation before admitting a file with the exact reason", async () => {
  const reader = new EspImageArtifactReader(await writeImage(APP));
  await expectPreAdmissionCancellation(reader);
});

it.each(["cancel", "close"] as const)(
  "settles decoding when the caller requests %s",
  async (action) => {
    const large = espImage({
      segments: [
        { address: 0x4038_0000, data: Buffer.alloc(256 * 1024, 0x5a) },
      ],
    });
    const reader = new EspImageArtifactReader(await writeImage(large));
    const controller = new AbortController();
    const reason = { stage: "decoding" };
    let completion: Promise<void> | undefined;
    let pending: Promise<unknown> | undefined;
    let decoded = 0;
    const decoding = createDeferred<void>();
    const create = espImageDecoding.createEspImageDecoder;
    const observer = vi
      .spyOn(espImageDecoding, "createEspImageDecoder")
      .mockImplementation((size) => {
        const decoder = create(size);
        return {
          write: (chunk) => {
            decoder.write(chunk);
            decoded += 1;
            decoding.resolve();
          },
          get satisfied() {
            return decoder.satisfied;
          },
          finish: () => decoder.finish(),
        };
      });
    try {
      pending = reader
        .entries(controller.signal)
        [Symbol.asyncIterator]()
        .next();
      await awaitAcknowledgement(
        decoding.promise,
        pending,
        "ESP image decoding",
      );
      const requestedAt = decoded;
      if (action === "cancel") controller.abort(reason);
      else completion = reader.close();
      await expect(pending).rejects.toMatchObject(
        action === "cancel"
          ? { reason: "cancelled", cause: reason }
          : { reason: "unavailable" },
      );
      await completion;
      expect(decoded).toBe(requestedAt);
      await reader.close();
      await expect(
        reader.entries()[Symbol.asyncIterator]().next(),
      ).rejects.toMatchObject({ reason: "unavailable" });
    } finally {
      try {
        await reader.close();
      } finally {
        await pending?.catch(() => undefined);
        observer.mockRestore();
      }
    }
  },
);
