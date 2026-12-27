import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";

import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { AndroidOtaPayloadArtifactReader } from "./AndroidOtaPayloadArtifactReader.js";
import { ArtifactEntryContentUnavailable } from "../resources/ArtifactReader.js";
import {
  androidOtaSignatureBlob,
  buildAndroidOtaPayload,
  fullAndroidOtaPayload,
  v1AndroidOtaPayload,
} from "../domain/firmware/androidOtaPayload.fixture.js";
import { ANDROID_OTA_MAX_SIGNATURE_BYTES } from "../domain/firmware/androidOtaPayload.js";
import { zipArchive } from "../domain/desktop/zipArchive.fixture.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  collectEntries,
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-android-ota-", name, bytes);

it.each([Buffer.from("HIDDEN"), Buffer.alloc(6)])(
  "keeps partition bytes but reports unclaimed blob data",
  async (gap) => {
    const data = Buffer.from("DATA");
    const bytes = buildAndroidOtaPayload({
      blockSize: 4,
      rawBlob: Buffer.concat([gap, data]),
      partitions: [
        {
          name: "system",
          operations: [{ type: 0, data, dataOffset: gap.length }],
        },
      ],
    });
    const path = await writeCarrier("gap.bin", bytes);
    const result = await readArtifactEntries(
      new AndroidOtaPayloadArtifactReader(path),
    );
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.contents.get("system.img")?.equals(data)).toBe(true);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(
      snapshot.limitations.some((note) =>
        note.includes("6 byte(s) in 1 range(s)"),
      ),
    ).toBe(true);
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "system.img")
        ?.hash_status,
    ).toBe("verified");
  },
);

it("keeps declared signature padding and zero-length operations complete", async () => {
  const bytes = buildAndroidOtaPayload({
    blockSize: 4,
    metadataSignature: androidOtaSignatureBlob(Buffer.alloc(6)),
    payloadSignature: androidOtaSignatureBlob(Buffer.alloc(20)),
    partitions: [
      {
        name: "system",
        newSize: 4,
        operations: [{ type: 6, dataOffset: 1000, dataLength: 0 }],
      },
    ],
  });
  const result = await scanCanonicalArtifactInventory(
    await writeCarrier("padded-signatures.bin", bytes),
  );
  expect(result.coverage.status).toBe("complete");
  expect(
    result.limitations.some((note) =>
      note.includes("inside the Android OTA blob span"),
    ),
  ).toBe(false);
});

it("distinguishes supported OTA payload bytes from opaque ZIP members", async () => {
  const archive = zipArchive([
    { name: "update.bin", data: fullAndroidOtaPayload(), method: 0 },
    { name: "old/payload.bin", data: v1AndroidOtaPayload(), method: 0 },
    { name: "notes/payload.bin", data: Buffer.from("nope"), method: 0 },
  ]);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("update.zip", archive),
  );
  expect(snapshot.manifest.root_format).toBe("zip");
  for (const [logical_path, artifact_format, artifact_kind] of [
    ["update.bin", "android-ota-payload", "container"],
    ["old/payload.bin", "file", "resource"],
    ["notes/payload.bin", "file", "resource"],
  ]) {
    expect(
      snapshot.occurrences.find((row) => row.logical_path === logical_path),
    ).toMatchObject({
      artifact_format,
      artifact_kind,
    });
  }
  expect(
    snapshot.occurrences.map(({ logical_path }) => logical_path).sort(),
  ).toEqual([".", "notes/payload.bin", "old/payload.bin", "update.bin"]);
});

it.each([
  ["outside", 1_700_000_000n, 1n << 53n, null],
  ["within", 1n << 53n, 1_700_000_000n, 1_700_000_000],
] as const)(
  "reports the last OTA timestamp when it is %s the exact integer range",
  async (_label, first, last, expected) => {
    const manifest = new BinaryWriter()
      .tag(14, WireType.Varint)
      .int64(first)
      .tag(14, WireType.Varint)
      .int64(last)
      .finish();
    const header = Buffer.alloc(24);
    header.write("CrAU");
    header.writeBigUInt64BE(2n, 4);
    header.writeBigUInt64BE(BigInt(manifest.length), 12);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("payload.bin", Buffer.concat([header, manifest])),
    );
    expect(
      snapshot.occurrences.find(({ logical_path }) => logical_path === "."),
    ).toMatchObject({
      format_metadata: { kind: "android-ota-payload", max_timestamp: expected },
    });
    expect(
      snapshot.limitations.some((note) => note.includes("max_timestamp")),
    ).toBe(expected === null);
  },
);

it("keeps the manifest when a partition exceeds the extraction limit", async () => {
  const path = await writeCarrier(
    "large.bin",
    buildAndroidOtaPayload({
      partitions: [
        {
          name: "boot",
          operations: [{ type: 0, data: Buffer.from("KERNEL") }],
        },
        {
          name: "system",
          newSize: 64 * 1024 * 1024,
          newHash: Buffer.alloc(32, 0xaa),
          operations: [
            { type: 6, dstExtents: [{ startBlock: 0, numBlocks: 1 }] },
          ],
        },
      ],
    }),
  );
  const reader = new AndroidOtaPayloadArtifactReader(path);
  try {
    const entries = await collectEntries(reader);
    const system = entries.find((entry) => entry.path === "system.img");
    await expect(reader.open(system!)).rejects.toBeInstanceOf(
      ArtifactEntryContentUnavailable,
    );
  } finally {
    await reader.close();
  }
  const kept = await scanCanonicalArtifactInventory(path);
  expect(kept.manifest.root_format).toBe("android-ota-payload");
  expect(
    kept.occurrences.find((row) => row.logical_path === ".")?.format_metadata,
  ).toMatchObject({
    kind: "android-ota-payload",
    partitions: [{ name: "boot" }, { name: "system" }],
  });
  expect(
    kept.occurrences.find((row) => row.logical_path === "system.img")
      ?.hash_status,
  ).toBe("unavailable");
});

it("keeps partition inventory when the blob is truncated", async () => {
  const full = fullAndroidOtaPayload();
  const metadataBytes =
    Number(full.readBigUInt64BE(12)) + full.readUInt32BE(20);
  const truncated = full.subarray(0, 24 + metadataBytes + 1);
  const path = await writeCarrier("truncated.bin", truncated);
  const reader = new AndroidOtaPayloadArtifactReader(path);
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map((entry) => entry.path)).toEqual([
      "boot.img",
      "system.img",
    ]);
    expect(coverage).toMatchObject([{ status: "unknown" }]);
    expect(coverage[0]?.limitations.join(" ")).toContain("truncated");
  } finally {
    await reader.close();
  }
  const kept = await scanCanonicalArtifactInventory(path);
  expect(kept.manifest.root_format).toBe("android-ota-payload");
  expect(kept.coverage.status).toBe("unknown");
  expect(kept.limitations.join(" ")).toContain("truncated");
  expect(
    kept.occurrences.find((row) => row.logical_path === ".")?.format_metadata,
  ).toMatchObject({
    kind: "android-ota-payload",
    blob_truncated: true,
    partitions: [{ name: "boot" }, { name: "system" }],
  });
  expect(
    kept.occurrences.filter(({ logical_path }) => logical_path !== "."),
  ).toMatchObject([
    { logical_path: "boot.img", hash_status: "unavailable" },
    { logical_path: "system.img", hash_status: "verified" },
  ]);
});

it.each([false, true])(
  "reports bytes after the declared OTA payload (signature present: %s)",
  async (signed) => {
    const signature = Buffer.from(
      new BinaryWriter()
        .tag(1, WireType.LengthDelimited)
        .bytes(new Uint8Array([0xaa, 0xbb]))
        .finish(),
    );
    const payload = buildAndroidOtaPayload({
      partitions: [
        { name: "boot", operations: [{ type: 0, data: Buffer.from("BOOT") }] },
      ],
      ...(signed
        ? { payloadSignature: signature }
        : {
            payloadSignature: Buffer.alloc(0),
            signaturesOffset: null,
            signaturesSize: null,
          }),
    });
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier(
        "unclaimed-tail.bin",
        Buffer.concat([payload, Buffer.from("extra")]),
      ),
    );
    expect(snapshot.coverage.status).toBe("unknown");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      payload_signature_blob_size: signed ? signature.length : null,
    });
    expect(snapshot.limitations.join(" ")).toContain(
      `5 byte(s) at offset ${String(payload.length)}`,
    );
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "boot.img"),
    ).toMatchObject({ hash_status: "verified" });
  },
);

it.each([
  { signaturesOffset: 0, signaturesSize: null },
  {
    signaturesOffset: null,
    signaturesSize: ANDROID_OTA_MAX_SIGNATURE_BYTES + 1,
  },
])(
  "reports one declared signature field without its pair ($signaturesOffset, $signaturesSize)",
  async ({ signaturesOffset, signaturesSize }) => {
    const { occurrences } = await scanCanonicalArtifactInventory(
      await writeCarrier(
        "one-signature-field.bin",
        buildAndroidOtaPayload({
          signaturesOffset,
          signaturesSize,
          payloadSignature: new Uint8Array(),
          partitions: [
            {
              name: "boot",
              operations: [{ type: 0, data: Buffer.from("BOOT") }],
            },
          ],
        }),
      ),
    );
    expect(occurrences).toMatchObject([
      {
        logical_path: ".",
        format_metadata: {
          signatures_offset: signaturesOffset,
          signatures_size: signaturesSize,
          payload_signature_blob_size: null,
          payload_signature_count: null,
        },
      },
      { logical_path: "boot.img", hash_status: "verified" },
    ]);
  },
);

it("reports partition metadata split into size and hash in either order", async () => {
  const partitions = ["boot", "vendor"].map((name, index) => {
    const data = Buffer.from(name);
    const next = [
      { size: data.length },
      { hash: createHash("sha256").update(data).digest() },
    ];
    const previous = [
      { size: data.length + 1 },
      { hash: Buffer.alloc(32, 0xab + index) },
    ];
    return {
      name,
      oldInfoFragments: index === 0 ? previous : previous.toReversed(),
      newInfoFragments: index === 0 ? next : next.toReversed(),
      operations: [{ type: 0, data }],
    };
  });
  const { occurrences } = await scanCanonicalArtifactInventory(
    await writeCarrier(
      "split-info.bin",
      buildAndroidOtaPayload({ partitions }),
    ),
  );
  expect(occurrences.slice(1)).toMatchObject(
    ["boot", "vendor"].map((name, index) => ({
      logical_path: `${name}.img`,
      hash_status: "verified",
      format_metadata: {
        new_partition_info: {
          size: name.length,
          hash_hex: createHash("sha256").update(name).digest("hex"),
        },
        old_partition_info: {
          size: name.length + 1,
          hash_hex: Buffer.alloc(32, 0xab + index).toString("hex"),
        },
      },
    })),
  );
});

it("reports unknown coverage when optional trailing payloadSignature is truncated", async () => {
  const signature = Buffer.from(
    new BinaryWriter()
      .tag(1, WireType.LengthDelimited)
      .bytes(new Uint8Array([0xaa, 0xbb]))
      .finish(),
  );
  const full = buildAndroidOtaPayload({
    partitions: [
      { name: "boot", operations: [{ type: 0, data: Buffer.from("BOOT") }] },
    ],
    payloadSignature: signature,
  });
  const completePath = await writeCarrier("complete-trailing-sig.bin", full);
  const truncatedPath = await writeCarrier(
    "truncated-trailing-sig.bin",
    full.subarray(0, full.length - 1),
  );

  for (const [path, expectedStatus, expectedTruncated, expectedSigCount] of [
    [completePath, "complete", false, 1],
    [truncatedPath, "unknown", true, null],
  ] as const) {
    const reader = new AndroidOtaPayloadArtifactReader(path);
    try {
      const { entries, coverage } = await collectEntriesWithCoverage(reader);
      expect(entries.map((entry) => entry.path)).toEqual(["boot.img"]);
      expect(coverage).toMatchObject([{ status: expectedStatus }]);
      expect(coverage[0]?.limitations.join(" ").includes("truncated")).toBe(
        expectedTruncated,
      );
    } finally {
      await reader.close();
    }

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.manifest.root_format).toBe("android-ota-payload");
    expect(snapshot.coverage.status).toBe(expectedStatus);
    expect(snapshot.limitations.join(" ").includes("truncated")).toBe(
      expectedTruncated,
    );
    expect(
      snapshot.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-ota-payload",
      blob_truncated: expectedTruncated,
      payload_signature_count: expectedSigCount,
      payload_signature_blob_size: signature.length,
    });
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "boot.img"),
    ).toMatchObject({ hash_status: "verified" });
  }
});

it("checks the stored OTA operation bytes when a partition hash is absent", async () => {
  const original = Buffer.from("BOOT");
  const dataHash = createHash("sha256").update(original).digest();
  for (const data of [original, Buffer.from("BOAT")]) {
    const path = await writeCarrier(
      "payload.bin",
      buildAndroidOtaPayload({
        partitions: [
          {
            name: "boot",
            omitNewHash: true,
            operations: [{ type: 0, data, dataHash }],
          },
        ],
      }),
    );
    const reader = closedAfterTest(new AndroidOtaPayloadArtifactReader(path));
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    if (entry === undefined) throw new Error("Missing boot partition");
    expect(entry).toMatchObject({
      path: "boot.img",
      declaredIntegrity: null,
    });
    const opened = reader.open(entry).then(buffer);
    if (data === original) {
      expect((await opened).equals(original)).toBe(true);
    } else {
      await expect(opened).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "declared-digest",
        message: expect.stringContaining("operation 0"),
      });
    }
  }
});

it("retains payload header and partitions when optional trailing payloadSignature parsing fails", async () => {
  const path = await writeCarrier(
    "bad-trailing-sig.bin",
    buildAndroidOtaPayload({
      partitions: [
        { name: "boot", operations: [{ type: 0, data: Buffer.from("BOOT") }] },
      ],
      payloadSignature: Buffer.from([0x0f, 0xff, 0xff, 0xff]),
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("android-ota-payload");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations.join(" ")).toContain(
    "Optional trailing payload signature could not be parsed",
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "android-ota-payload",
    payload_signature_count: null,
    partitions: [{ name: "boot" }],
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "boot.img"),
  ).toMatchObject({ hash_status: "verified" });
});

it("refuses trailing payloadSignature blobs that exceed the fixed signature count limit", async () => {
  const writer = new BinaryWriter();
  for (let index = 0; index < 65; index += 1)
    writer.tag(1, WireType.LengthDelimited).bytes(new Uint8Array([index]));
  const path = await writeCarrier(
    "too-many-trailing-sigs.bin",
    buildAndroidOtaPayload({
      partitions: [
        { name: "boot", operations: [{ type: 0, data: Buffer.from("BOOT") }] },
      ],
      payloadSignature: Buffer.from(writer.finish()),
    }),
  );
  const reader = new AndroidOtaPayloadArtifactReader(path);
  try {
    await expect(
      reader.entries()[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      message: expect.stringContaining("signature count"),
    });
  } finally {
    await reader.close();
  }
  await expect(scanCanonicalArtifactInventory(path)).rejects.toThrow(
    /signature count exceeds the fixed 64-signature ceiling/u,
  );
});
