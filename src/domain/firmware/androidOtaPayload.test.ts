import { zstdByteFrame } from "../../../tests/fixtures/zstandardByteFrame.js";
import { createHash } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { runWithAnalysisOperationSnapshot } from "../analysisOperationSnapshot.js";
import { ConfigurationError } from "../configurationErrors.js";
import { ZSTD_MAX_FRAMES_ENVIRONMENT } from "../compression/zstandardFrameAllowance.js";
import {
  MAXIMUM_ZSTD_MAX_FRAMES,
  MINIMUM_ZSTD_MAX_FRAMES,
} from "../analysisResourceLimits.js";

import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { expect, it } from "vitest";

import {
  ANDROID_OTA_HEADER_V2_BYTES,
  ANDROID_OTA_MAGIC,
  ANDROID_OTA_MAX_EXTENTS_TOTAL,
  ANDROID_OTA_MAX_EXTRACT_BYTES,
  ANDROID_OTA_MAX_GROUP_PARTITION_NAMES,
  ANDROID_OTA_MAX_MANIFEST_BYTES,
  ANDROID_OTA_MAX_PARTITIONS,
  ANDROID_OTA_MAX_SIGNATURE_BYTES,
  ANDROID_OTA_PAYLOAD_LIMITATIONS,
  parseAndroidOtaHeader,
  parseAndroidOtaPayload,
  recognizeAndroidOtaPayload,
  reconstructAndroidOtaPartitionCooperative,
  withAndroidOtaPayloadSignature,
  type AndroidOtaPartition,
} from "./androidOtaPayload.js";
import {
  androidOtaSignatureBlob,
  buildAndroidOtaPayload,
  deltaAndroidOtaPayload,
  fullAndroidOtaPayload,
  unknownOperationAndroidOtaPayload,
  v1AndroidOtaPayload,
} from "./androidOtaPayload.fixture.js";

const parse = (bytes: Uint8Array) => {
  const header = parseAndroidOtaHeader(bytes, bytes.length);
  if (!header.ok) return header;
  const { manifestOffset, metadataPrefixEnd } = header.value;
  const parsed = parseAndroidOtaPayload(
    header.value,
    bytes.subarray(manifestOffset, metadataPrefixEnd),
    bytes.length,
  );
  if (!parsed.ok || parsed.value.payloadSignatureRange === null) return parsed;
  const { offset, bytes: length } = parsed.value.payloadSignatureRange;
  return withAndroidOtaPayloadSignature(
    parsed.value,
    bytes.subarray(offset, offset + length),
  );
};

it.each([
  ["contiguous", "AAAABBBB", [0, 4], 0, 0, 0],
  ["prefix", "HIDDENAAAABBBB", [6, 10], 6, 1, 0],
  ["interior", "AAAAHIDDENBBBB", [0, 10], 6, 1, 4],
  ["before signature", "AAAABBBBHIDDEN", [0, 4], 6, 1, 8],
  ["NUL interior", "AAAA\0\0\0\0\0\0BBBB", [0, 10], 6, 1, 4],
  ["multiple gaps", "xxAAAAYYBBBBzzz", [2, 8], 7, 3, 0],
  ["reordered", "BBBBAAAA", [4, 0], 0, 0, 0],
  ["shared", "AAAA", [0, 0], 0, 0, 0],
  ["overlapping", "AAAAAA", [0, 2], 0, 0, 0],
] as const)(
  "accounts for %s operation blob ranges",
  (_name, raw, offsets, count, ranges, first) => {
    const parsed = parse(
      buildAndroidOtaPayload({
        blockSize: 4,
        rawBlob: Buffer.from(raw),
        partitions: [
          {
            name: "system",
            operations: offsets.map((dataOffset, index) => ({
              type: 0,
              dataOffset,
              data: Buffer.from(raw).subarray(dataOffset, dataOffset + 4),
              dstExtents: [{ startBlock: index, numBlocks: 1 }],
            })),
          },
        ],
      }),
    );
    if (!parsed.ok) throw parsed.error;
    const notes = parsed.value.limitations.filter((note) =>
      note.includes("inside the Android OTA blob span"),
    );
    expect(notes).toEqual(
      count === 0
        ? []
        : [
            `${String(count)} byte(s) in ${String(ranges)} range(s), the first at offset ${String(parsed.value.header.blobOffset + first)}, inside the Android OTA blob span were not claimed by operations or the payload signature and were not inventoried.`,
          ],
    );
    if (count > 0) expect(parsed.value.unclaimedInteriorBytes).toBe(count);
    expect(parsed.value.unclaimedSuffixBytes).toBe(0);
  },
);

it("claims blob data declared by merge operations", () => {
  const parsed = parse(
    buildAndroidOtaPayload({
      blockSize: 4,
      partitions: [
        {
          name: "system",
          operations: [{ type: 0, data: Buffer.from("NEW!") }],
          mergeOperations: [{ type: 0, data: Buffer.from("MRGD") }],
        },
      ],
    }),
  );
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.partitions[0]?.mergeOperationCount).toBe(1);
  expect(parsed.value.unclaimedInteriorBytes).toBe(0);
  expect(parsed.value.unclaimedSuffixBytes).toBe(0);
  expect(
    parsed.value.limitations.filter((note) =>
      note.includes("inside the Android OTA blob span"),
    ),
  ).toEqual([]);
});

const reconstructPartition = (
  partition: AndroidOtaPartition,
  blockSize: number,
  readBlob: (offset: number, length: number) => Uint8Array,
  options?: { readonly verifyDeclaredHash?: boolean },
) =>
  reconstructAndroidOtaPartitionCooperative(
    partition,
    blockSize,
    readBlob,
    async () => {},
    options,
  );

it("does not count unchecked gap bytes when the blob is truncated", () => {
  const bytes = buildAndroidOtaPayload({
    blockSize: 4,
    rawBlob: Buffer.from("HIDDENDATA"),
    partitions: [
      {
        name: "system",
        operations: [{ type: 0, dataOffset: 6, data: Buffer.from("DATA") }],
      },
    ],
  });
  const header = parseAndroidOtaHeader(bytes, bytes.length);
  if (!header.ok) throw header.error;
  const parsed = parse(bytes.subarray(0, header.value.blobOffset + 2));
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.blobTruncated).toBe(true);
  expect(
    parsed.value.limitations.some((note) =>
      note.includes("inside the Android OTA blob span"),
    ),
  ).toBe(false);
});

const header = (fields: {
  readonly version?: bigint;
  readonly manifestSize?: bigint;
  readonly metadataSignatureSize?: number;
  readonly length?: number;
}): Buffer => {
  const bytes = Buffer.alloc(fields.length ?? ANDROID_OTA_HEADER_V2_BYTES);
  bytes.write(ANDROID_OTA_MAGIC, 0, "latin1");
  if (bytes.length >= 12) bytes.writeBigUInt64BE(fields.version ?? 2n, 4);
  if (bytes.length >= 20) bytes.writeBigUInt64BE(fields.manifestSize ?? 0n, 12);
  if (bytes.length >= 24)
    bytes.writeUInt32BE(fields.metadataSignatureSize ?? 0, 20);
  return bytes;
};

it.each([0, 4])(
  "merges empty PartitionInfo occurrences and keeps last scalar values (size: %s)",
  (size) => {
    const hash = Buffer.alloc(32, 0xab);
    const fragments = [
      { size: 8, hash: Buffer.alloc(32) },
      { size },
      { hash },
      {},
    ];
    const bytes = buildAndroidOtaPayload({
      partitions: [
        {
          name: "boot",
          oldInfoFragments: fragments,
          newInfoFragments: fragments,
          operations: [{ type: 0, data: Buffer.from("BOOT") }],
        },
      ],
    });
    const parsed = parse(bytes);
    if (!parsed.ok) throw parsed.error;
    expect(parsed.value.partitions[0]).toMatchObject({
      oldPartitionInfo: { size, hashHex: hash.toString("hex") },
      newPartitionInfo: { size, hashHex: hash.toString("hex") },
    });
  },
);

it("recognizes CrAU v2 and refuses any other readable major version", () => {
  const recognize = (bytes: Buffer) =>
    recognizeAndroidOtaPayload(bytes, bytes.length);
  expect(recognize(Buffer.from("nope"))).toBeUndefined();
  expect(recognize(Buffer.from("CrAU"))).toEqual({
    state: "recognized",
  });
  expect(recognize(header({}))).toEqual({
    state: "recognized",
  });
  expect(recognize(header({ version: 3n }))).toEqual({
    state: "refused",
    reason: expect.stringContaining("major version 3"),
  });
});

it("inventories a full payload with REPLACE, ZERO, dynamic groups and apex_info", () => {
  const bytes = fullAndroidOtaPayload();
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value).toMatchObject({
    header: { magic: "CrAU", majorVersion: 2 },
    payloadKind: "full",
    minorVersion: 0,
    blockSize: 4096,
    maxTimestamp: 1_700_000_000,
    partialUpdate: false,
    securityPatchLevel: "2024-01-05",
    snapshotEnabled: true,
    vabcEnabled: true,
    vabcCompressionParam: "gz",
    blobTruncated: false,
    metadataSignatureCount: 1,
    payloadSignatureCount: 1,
  });
  expect(parsed.value.partitions.map((partition) => partition.name)).toEqual([
    "boot",
    "system",
  ]);
  expect(parsed.value.partitions[0]).toMatchObject({
    extractable: true,
    filesystemType: "raw",
    operationCounts: [{ type: "REPLACE", type_code: 0, count: 1 }],
  });
  expect(parsed.value.partitions[1]).toMatchObject({
    extractable: true,
    runPostinstall: true,
    postinstallPath: "system/bin/otapreopt_script",
    mergeOperationCount: 2,
    estimateCowSize: 4096,
    operationCounts: [{ type: "ZERO", type_code: 6, count: 1 }],
  });
  expect(parsed.value.dynamicPartitionGroups).toEqual([
    { name: "super", size: 64 * 1024 * 1024, partitionNames: ["system"] },
  ]);
  expect(parsed.value.apexInfo).toEqual([
    {
      packageName: "com.android.runtime",
      version: 340090000,
      isCompressed: true,
      decompressedSize: 12_000_000,
    },
  ]);
  expect(parsed.value.limitations.join(" ")).toContain("not verified");
});

it("inventories a delta payload without applying SOURCE_COPY or BROTLI_BSDIFF", async () => {
  const parsed = parse(deltaAndroidOtaPayload());
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.payloadKind).toBe("delta");
  expect(parsed.value.minorVersion).toBe(4);
  expect(parsed.value.partitions[0]).toMatchObject({
    name: "vendor",
    extractable: false,
    oldPartitionInfo: { size: 4096 },
    operationCounts: [
      { type: "SOURCE_COPY", type_code: 4, count: 1 },
      { type: "BROTLI_BSDIFF", type_code: 10, count: 1 },
    ],
  });
  const reconstructed = await reconstructPartition(
    parsed.value.partitions[0]!,
    parsed.value.blockSize,
    () => new Uint8Array(),
  );
  expect(reconstructed).toMatchObject({
    ok: false,
    error: { _tag: "AndroidOtaPayloadUnsupportedOperation", typeCode: 4 },
  });
});

it("counts an unknown InstallOperation type as unknown", () => {
  const parsed = parse(unknownOperationAndroidOtaPayload());
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.partitions[0]?.operationCounts).toEqual([
    { type: "unknown", type_code: 99, count: 1 },
  ]);
});

it("reconstructs REPLACE_ZSTD payloads", async () => {
  const plain = Buffer.from("zstd-partition-bytes");
  const compressed = zstdCompressSync(plain);
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "vendor",
        operations: [
          {
            type: 14,
            data: compressed,
            dataHash: createHash("sha256").update(compressed).digest(),
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.partitions[0]?.extractable).toBe(true);
  const blob = bytes.subarray(parsed.value.header.blobOffset);
  const reconstructed = await reconstructPartition(
    parsed.value.partitions[0]!,
    parsed.value.blockSize,
    (offset, length) => blob.subarray(offset, offset + length),
  );
  if (!reconstructed.ok) throw reconstructed.error;
  expect(
    Buffer.from(reconstructed.value.subarray(0, plain.length)).equals(plain),
  ).toBe(true);
});

it("rejects unread REPLACE_ZSTD bytes and accepts a second frame", async () => {
  const plain = Buffer.from("zstd partition");
  const trailing = buildAndroidOtaPayload({
    partitions: [
      {
        name: "vendor",
        operations: [
          {
            type: 14,
            data: Buffer.concat([zstdCompressSync(plain), Buffer.of(0)]),
          },
        ],
      },
    ],
  });
  const trailingParsed = parse(trailing);
  if (!trailingParsed.ok) throw trailingParsed.error;
  const trailingBlob = trailing.subarray(
    trailingParsed.value.header.blobOffset,
  );
  expect(
    await reconstructPartition(
      trailingParsed.value.partitions[0]!,
      trailingParsed.value.blockSize,
      (offset, length) => trailingBlob.subarray(offset, offset + length),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { field: "trailing_bytes" },
    },
  });

  const frames = Buffer.concat([zstdByteFrame(0x61), zstdByteFrame(0x62)]);
  const concatenated = buildAndroidOtaPayload({
    partitions: [
      {
        name: "vendor",
        newSize: 2,
        omitNewHash: true,
        operations: [
          {
            type: 14,
            data: frames,
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(concatenated);
  if (!parsed.ok) throw parsed.error;
  const blob = concatenated.subarray(parsed.value.header.blobOffset);
  const read = (offset: number, length: number) =>
    blob.subarray(offset, offset + length);
  const reconstructed = await reconstructPartition(
    parsed.value.partitions[0]!,
    parsed.value.blockSize,
    read,
    { verifyDeclaredHash: false },
  );
  if (!reconstructed.ok) throw reconstructed.error;
  expect([...reconstructed.value.subarray(0, 2)]).toEqual([0x61, 0x62]);
  expect(
    await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "zstd.max_frames": 1 } },
      () =>
        reconstructPartition(
          parsed.value.partitions[0]!,
          parsed.value.blockSize,
          read,
          { verifyDeclaredHash: false },
        ),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "ZstandardFrameWorkRefusal",
      reason: "work_limit",
      setting: "zstd.max_frames",
      value: 1,
      source: "runtime",
      minimum: MINIMUM_ZSTD_MAX_FRAMES,
      maximum: MAXIMUM_ZSTD_MAX_FRAMES,
    },
  });
});

it("keeps an invalid REPLACE_ZSTD allowance out of the malformed path", async () => {
  const plain = Buffer.from("zstd-partition-bytes");
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "vendor",
        operations: [
          {
            type: 14,
            data: zstdCompressSync(plain),
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const blob = bytes.subarray(parsed.value.header.blobOffset);
  const reconstruct = () =>
    reconstructPartition(
      parsed.value.partitions[0]!,
      parsed.value.blockSize,
      (offset, length) => blob.subarray(offset, offset + length),
    );
  const previous = process.env[ZSTD_MAX_FRAMES_ENVIRONMENT];
  process.env[ZSTD_MAX_FRAMES_ENVIRONMENT] = "0";
  try {
    const refused = await reconstruct();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBeInstanceOf(ConfigurationError);
    const recovered = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "zstd.max_frames": 8 } },
      reconstruct,
    );
    expect(recovered.ok).toBe(true);
  } finally {
    if (previous === undefined) delete process.env[ZSTD_MAX_FRAMES_ENVIRONMENT];
    else process.env[ZSTD_MAX_FRAMES_ENVIRONMENT] = previous;
  }
});

it("refuses REPLACE_ZSTD output past destination extents as a capacity limit", async () => {
  const plain = Buffer.alloc(8192, 0x61);
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "vendor",
        newSize: 4096,
        operations: [
          {
            type: 14,
            data: zstdCompressSync(plain),
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const blob = bytes.subarray(parsed.value.header.blobOffset);
  expect(
    await reconstructPartition(
      parsed.value.partitions[0]!,
      parsed.value.blockSize,
      (offset, length) => blob.subarray(offset, offset + length),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      failure: { kind: "limit", limit: { maximum: 4096 } },
    },
  });
});

it("refuses a v1 header as an unsupported version", () => {
  const bytes = v1AndroidOtaPayload();
  expect(parseAndroidOtaHeader(bytes, bytes.length)).toMatchObject({
    ok: false,
    error: {
      kind: "unsupported",
      message: expect.stringContaining("major version 1"),
      failure: { field: "major_version" },
    },
  });
});

it("refuses a bad magic, truncated header, and a truncated manifest", () => {
  expect(parse(Buffer.from("XXXX"))).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
  expect(parse(header({ length: 12 }))).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: {
        offset: 0,
        field: "header",
        extent: { availableBytes: 12, requiredBytes: 24 },
      },
    },
  });
  const full = fullAndroidOtaPayload();
  const parsed = parse(full);
  if (!parsed.ok) throw parsed.error;
  const cut = full.subarray(
    0,
    parsed.value.header.manifestOffset +
      Math.min(8, parsed.value.header.manifestSize),
  );
  expect(parse(cut)).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: {
        offset: parsed.value.header.manifestOffset,
        field: "manifest",
        extent: {
          availableBytes: Math.min(8, parsed.value.header.manifestSize),
          requiredBytes: parsed.value.header.manifestSize,
        },
      },
    },
  });
});

it("keeps a complete manifest when the blob is truncated", async () => {
  const full = fullAndroidOtaPayload();
  const parsed = parse(full);
  if (!parsed.ok) throw parsed.error;
  const truncated = full.subarray(0, parsed.value.header.blobOffset + 1);
  const kept = parse(truncated);
  if (!kept.ok) throw kept.error;
  expect(kept.value.blobTruncated).toBe(true);
  expect(kept.value.partitions.map((partition) => partition.name)).toEqual([
    "boot",
    "system",
  ]);
  expect(kept.value.partitions[0]?.extractable).toBe(false);
  expect(kept.value.partitions[0]?.extractRefusal).toBe("blob_truncated");
  expect(kept.value.limitations.join(" ")).toContain("truncated");
  expect(
    await reconstructPartition(
      kept.value.partitions[0]!,
      kept.value.blockSize,
      () => new Uint8Array(),
    ),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AndroidOtaPayloadBlobTruncated" },
  });
});

it("names the extraction ceiling, not unsupported operations, for a large REPLACE partition", async () => {
  const blockSize = 4096;
  const newSize = ANDROID_OTA_MAX_EXTRACT_BYTES + blockSize;
  const parsed = parse(
    buildAndroidOtaPayload({
      blockSize,
      partitions: [
        {
          name: "super",
          newSize,
          operations: [
            {
              type: 0,
              data: Buffer.from("SUPER"),
              dstExtents: [{ startBlock: 0, numBlocks: newSize / blockSize }],
            },
          ],
        },
      ],
    }),
  );
  if (!parsed.ok) throw parsed.error;
  const [partition] = parsed.value.partitions;
  expect(partition).toMatchObject({
    extractable: false,
    extractRefusal: "size_limit",
  });
  expect(parsed.value.limitations).toContain(
    ANDROID_OTA_PAYLOAD_LIMITATIONS.partitionSizeLimit,
  );
  expect(parsed.value.limitations).not.toContain(
    ANDROID_OTA_PAYLOAD_LIMITATIONS.unsupportedOperations,
  );
  expect(
    await reconstructPartition(partition!, blockSize, () => {
      throw new Error("a refused partition reads no operation data");
    }),
  ).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { maximum: ANDROID_OTA_MAX_EXTRACT_BYTES },
      },
    },
  });
});

it.each([
  { signaturesOffset: 0, signaturesSize: null },
  {
    signaturesOffset: null,
    signaturesSize: ANDROID_OTA_MAX_SIGNATURE_BYTES + 1,
  },
])(
  "reconstructs a partition when one payload signature coordinate is absent ($signaturesOffset, $signaturesSize)",
  async ({ signaturesOffset, signaturesSize }) => {
    const data = Buffer.from("BOOT");
    const bytes = buildAndroidOtaPayload({
      signaturesOffset,
      signaturesSize,
      payloadSignature: new Uint8Array(),
      partitions: [{ name: "boot", operations: [{ type: 0, data }] }],
    });
    const parsed = parse(bytes);
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        signaturesOffset,
        signaturesSize,
        payloadSignatureBlobSize: null,
        payloadSignatureCount: null,
        blobTruncated: false,
      },
    });
    if (!parsed.ok) throw parsed.error;
    const { blobOffset } = parsed.value.header;
    expect(
      await reconstructPartition(
        parsed.value.partitions[0]!,
        parsed.value.blockSize,
        (offset, length) =>
          bytes.subarray(blobOffset + offset, blobOffset + offset + length),
      ),
    ).toEqual({ ok: true, value: data });
  },
);

it("refuses operation data that overruns the payload blob", () => {
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "boot",
        operations: [
          {
            type: 0,
            dataOffset: 50,
            dataLength: 10,
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  expect(parse(bytes)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("refuses an explicit zero manifest block_size as malformed", () => {
  const bytes = buildAndroidOtaPayload({
    blockSize: 0,
    partitions: [],
  });
  expect(parse(bytes)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("refuses a truncated protobuf field in the manifest", () => {
  const writer = new BinaryWriter();
  writer.tag(13, WireType.LengthDelimited).bytes(Uint8Array.of(0x80));
  const manifest = writer.finish();
  const bytes = Buffer.concat([
    header({ manifestSize: BigInt(manifest.length) }),
    Buffer.from(manifest),
  ]);
  expect(parse(bytes)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("reports a manifest beyond EOF before applying the manifest allowance", () => {
  const manifestSize = ANDROID_OTA_MAX_MANIFEST_BYTES + 1;
  const bytes = header({ manifestSize: BigInt(manifestSize) });
  const end = ANDROID_OTA_HEADER_V2_BYTES + manifestSize;
  expect(parseAndroidOtaHeader(bytes, end)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { maximum: ANDROID_OTA_MAX_MANIFEST_BYTES },
      },
    },
  });
  expect(parseAndroidOtaHeader(bytes, end - 1)).toMatchObject({
    ok: false,
    error: { kind: "truncated" },
  });
});

it.each(["metadata", "payload"] as const)(
  "limits a backed %s signature and keeps the manifest if that signature is incomplete",
  (kind) => {
    const signature = androidOtaSignatureBlob(
      Buffer.alloc(ANDROID_OTA_MAX_SIGNATURE_BYTES),
    );
    const empty = new Uint8Array();
    const bytes = buildAndroidOtaPayload({
      partitions: [],
      ...(kind === "metadata"
        ? {
            metadataSignature: signature,
            payloadSignature: empty,
            signaturesOffset: null,
            signaturesSize: null,
          }
        : { metadataSignature: empty, payloadSignature: signature }),
    });
    expect(parse(bytes)).toMatchObject({
      ok: false,
      error: {
        failure: {
          kind: "limit",
          limit: { maximum: ANDROID_OTA_MAX_SIGNATURE_BYTES },
        },
      },
    });
    expect(parse(bytes.subarray(0, -1))).toMatchObject({
      ok: true,
      value: {
        blobTruncated: true,
        metadataSignatureBlobSize: kind === "metadata" ? signature.length : 0,
        metadataSignatureCount: null,
        payloadSignatureBlobSize: kind === "payload" ? signature.length : null,
        payloadSignatureRange: null,
        payloadSignatureCount: null,
      },
    });
  },
);

it("refuses manifest extents past the total extent budget as a capacity limit", () => {
  const extents = new Uint8Array((ANDROID_OTA_MAX_EXTENTS_TOTAL + 1) * 2);
  for (let at = 0; at < extents.length; at += 2) extents[at] = 0x32;
  const operation = new BinaryWriter()
    .tag(1, WireType.Varint)
    .int32(0)
    .finish();
  const partition = new BinaryWriter()
    .tag(1, WireType.LengthDelimited)
    .string("system")
    .tag(8, WireType.LengthDelimited)
    .bytes(Buffer.concat([operation, extents]))
    .finish();
  const manifest = new BinaryWriter()
    .tag(13, WireType.LengthDelimited)
    .bytes(partition)
    .finish();
  const bytes = Buffer.concat([
    header({ manifestSize: BigInt(manifest.length) }),
    Buffer.from(manifest),
  ]);
  expect(parse(bytes)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { maximum: ANDROID_OTA_MAX_EXTENTS_TOTAL },
      },
    },
  });
});

it("refuses group partition names past the manifest-wide budget as a capacity limit", () => {
  const group = (names: number) => {
    const writer = new BinaryWriter()
      .tag(1, WireType.LengthDelimited)
      .string("super");
    for (let index = 0; index < names; index += 1)
      writer.tag(3, WireType.LengthDelimited).string("");
    return writer.finish();
  };
  const half = ANDROID_OTA_MAX_GROUP_PARTITION_NAMES / 2;
  const metadata = new BinaryWriter()
    .tag(1, WireType.LengthDelimited)
    .bytes(group(half))
    .tag(1, WireType.LengthDelimited)
    .bytes(group(half + 1))
    .finish();
  const manifest = new BinaryWriter()
    .tag(15, WireType.LengthDelimited)
    .bytes(metadata)
    .finish();
  const bytes = Buffer.concat([
    header({ manifestSize: BigInt(manifest.length) }),
    Buffer.from(manifest),
  ]);
  expect(parse(bytes)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { maximum: ANDROID_OTA_MAX_GROUP_PARTITION_NAMES },
      },
    },
  });
});

it("reports a reconstructed hash mismatch without inventing a matching digest", async () => {
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "boot",
        newHash: Buffer.alloc(32, 0xff),
        operations: [{ type: 0, data: Buffer.from("BOOT") }],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const blob = bytes.subarray(parsed.value.header.blobOffset);
  expect(
    await reconstructPartition(
      parsed.value.partitions[0]!,
      parsed.value.blockSize,
      (offset, length) => blob.subarray(offset, offset + length),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AndroidOtaPayloadIntegrityFailure",
      declaredHashHex: "ff".repeat(32),
    },
  });
});

it("charges repeated operations on one blob against the reconstruction budget", async () => {
  const blockSize = 4096;
  const bytes = buildAndroidOtaPayload({
    blockSize,
    partitions: [
      {
        name: "boot",
        newSize: blockSize,
        operations: [
          {
            type: 0,
            data: Buffer.from("BOOT"),
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const [partition] = parsed.value.partitions;
  const [operation] = partition!.operations;
  const repeats = ANDROID_OTA_MAX_EXTRACT_BYTES / blockSize + 1;
  expect(
    await reconstructPartition(
      {
        ...partition!,
        operations: Array.from({ length: repeats }, () => operation!),
      },
      blockSize,
      () => {
        throw new Error("an over-budget partition reads no operation data");
      },
    ),
  ).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "limit",
        limit: { maximum: ANDROID_OTA_MAX_EXTRACT_BYTES },
      },
    },
  });
});

it("refuses destination extents outside the image and short operation data", async () => {
  const blockSize = 4096;
  const reconstruct = (
    dstExtents: readonly { startBlock: number; numBlocks: number }[],
    data: Buffer,
  ) => {
    const bytes = buildAndroidOtaPayload({
      blockSize,
      partitions: [
        {
          name: "boot",
          newSize: blockSize,
          operations: [{ type: 0, data, dstExtents }],
        },
      ],
    });
    const parsed = parse(bytes);
    if (!parsed.ok) throw parsed.error;
    const blob = bytes.subarray(parsed.value.header.blobOffset);
    return reconstructPartition(
      parsed.value.partitions[0]!,
      blockSize,
      (offset, length) => blob.subarray(offset, offset + length),
      { verifyDeclaredHash: false },
    );
  };
  const refused = {
    ok: false,
    error: { kind: "malformed" },
  };
  expect(
    await reconstruct(
      [{ startBlock: 1, numBlocks: 1 }],
      Buffer.alloc(blockSize, 0x41),
    ),
  ).toMatchObject(refused);
  expect(
    await reconstruct(
      [{ startBlock: 0, numBlocks: 2 }],
      Buffer.alloc(blockSize * 2, 0x41),
    ),
  ).toMatchObject(refused);
  expect(
    await reconstruct([{ startBlock: 0, numBlocks: 1 }], Buffer.from("BOOT")),
  ).toMatchObject(refused);
  expect(
    await reconstruct(
      [{ startBlock: 0, numBlocks: 1 }],
      Buffer.alloc(blockSize, 0x41),
    ),
  ).toMatchObject({ ok: true });
});

it("refuses reconstruction when destination extents leave blocks unwritten", async () => {
  const blockSize = 4096;
  const bytes = buildAndroidOtaPayload({
    blockSize,
    partitions: [
      {
        name: "boot",
        newSize: blockSize * 2,
        operations: [
          {
            type: 0,
            data: Buffer.alloc(blockSize, 0x41),
            dstExtents: [{ startBlock: 0, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const blob = bytes.subarray(parsed.value.header.blobOffset);
  expect(
    await reconstructPartition(
      parsed.value.partitions[0]!,
      blockSize,
      (offset, length) => blob.subarray(offset, offset + length),
      { verifyDeclaredHash: false },
    ),
  ).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("names duplicate partitions with a per-name suffix that skips taken names", () => {
  const parsed = parse(
    buildAndroidOtaPayload({
      partitions: ["boot", "boot-2", "boot", "boot", "boot"].map((name) => ({
        name,
        operations: [],
      })),
    }),
  );
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value.partitions.map((partition) => partition.path)).toEqual([
    "boot.img",
    "boot-2.img",
    "boot-1.img",
    "boot-3.img",
    "boot-4.img",
  ]);
});

it("keeps duplicate partition naming linear at the partition count limit", () => {
  const name = "d".repeat(1024);
  const bytes = buildAndroidOtaPayload({
    partitions: Array.from({ length: ANDROID_OTA_MAX_PARTITIONS }, () => ({
      name,
      operations: [],
    })),
  });
  const started = performance.now();
  const parsed = parse(bytes);
  expect(performance.now() - started).toBeLessThan(1000);
  if (!parsed.ok) throw parsed.error;
  const paths = parsed.value.partitions.map((partition) => partition.path);
  expect(new Set(paths).size).toBe(ANDROID_OTA_MAX_PARTITIONS);
  expect(paths.at(-1)).toBe(
    `${name}-${String(ANDROID_OTA_MAX_PARTITIONS - 1)}.img`,
  );
});

it("treats empty operation digests as absent and rejects malformed lengths", () => {
  const data = Buffer.from("BOOT");
  for (const dataHash of [Buffer.alloc(0), Buffer.alloc(31)]) {
    const parsed = parse(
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
    if (dataHash.length === 0) {
      expect(parsed).toMatchObject({
        ok: true,
        value: { partitions: [{ operations: [{ dataHashHex: null }] }] },
      });
    } else {
      expect(parsed).toMatchObject({
        ok: false,
        error: {
          message: expect.stringContaining(
            "data_sha256_hash must be 32 bytes or empty",
          ),
        },
      });
    }
  }
});

it("compares each digest claim when operation data is shared", async () => {
  const data = Buffer.alloc(4096, 0x42);
  const expected = createHash("sha256").update(data).digest();
  const conflicting = Buffer.alloc(32);
  const bytes = buildAndroidOtaPayload({
    partitions: [
      {
        name: "boot",
        newSize: 8192,
        omitNewHash: true,
        operations: [
          { type: 0, data, dataHash: expected },
          {
            type: 0,
            dataOffset: 0,
            dataLength: data.length,
            dataHash: conflicting,
            dstExtents: [{ startBlock: 1, numBlocks: 1 }],
          },
        ],
      },
    ],
  });
  const parsed = parse(bytes);
  if (!parsed.ok) throw parsed.error;
  const [partition] = parsed.value.partitions;
  if (partition === undefined) throw new Error("Missing boot partition");
  const { blobOffset } = parsed.value.header;
  const blob = bytes.subarray(blobOffset, blobOffset + data.length);
  expect(
    await reconstructPartition(partition, parsed.value.blockSize, () => blob),
  ).toMatchObject({
    ok: false,
    error: {
      _tag: "AndroidOtaPayloadIntegrityFailure",
      message: expect.stringContaining("operation 1"),
      declaredHashHex: conflicting.toString("hex"),
      observedHashHex: expected.toString("hex"),
    },
  });
});
