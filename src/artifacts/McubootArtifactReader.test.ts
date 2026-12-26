import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { McubootArtifactReader } from "./McubootArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { MCUBOOT_INLINE_TLV_LIMIT } from "../domain/firmware/mcuboot.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import {
  buildMcubootImage,
  type McubootImageFixture,
} from "../domain/firmware/mcuboot.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const writeMcuboot = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-mcuboot-", name, bytes);

it("inventories and extracts a signed MCUboot image with protected and unprotected TLVs", async () => {
  const payload = Buffer.from([
    0x00, 0x80, 0x00, 0x20, 0x01, 0x02, 0x02, 0x08, 0x70, 0x47, 0x00, 0xbf,
  ]);
  const secCnt = Buffer.alloc(4);
  secCnt.writeUInt32LE(7, 0);
  const dep = Buffer.alloc(12);
  dep[0] = 1;
  dep[4] = 2;
  dep[5] = 0;
  dep.writeUInt16LE(1, 6);
  dep.writeUInt32LE(5, 8);

  const keyhash = createHash("sha256").update("mcuboot-ec256-pub").digest();
  const sig = Buffer.alloc(70, 0x30);
  const image = buildMcubootImage({
    loadAddress: 0x0802_0000,
    headerSize: 512,
    payload,
    protectedTlvs: [
      { type: 0x50, value: secCnt },
      { type: 0x40, value: dep },
    ],
    unprotectedTlvs: [
      { type: 0x01, value: keyhash },
      { type: 0x22, value: sig },
    ],
  });

  const path = await writeMcuboot("zephyr.signed.bin", image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mcuboot");
  expect(snapshot.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "mcuboot",
      load_address: 0x0802_0000,
      header_size: 512,
      protected_tlv_size: 28,
      image_size: payload.length,
      encrypted: false,
      compressed: false,
      security_counter: 7,
      trailing_bytes: 0,
      trailing_erased_only: true,
      version: {
        major: 1,
        minor: 2,
        revision: 3,
        build_num: 42,
        text: "1.2.3+42",
      },
      digests: [
        {
          area: "unprotected",
          algorithm: "sha256",
          status: "valid",
        },
      ],
      signatures: [
        {
          area: "unprotected",
          algorithm: "ecdsa-sig",
          length: 70,
          keyhash: keyhash.toString("hex"),
          status: "unverified",
        },
      ],
      dependencies: [
        {
          image_id: 1,
          version_text: "2.0.1+5",
        },
      ],
      omitted_tlv_records: 0,
    },
  });

  const regions = Object.fromEntries(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.source_location]),
  );
  expect(regions).toEqual({
    "payload.bin": { offset: 512, length: payload.length },
    "protected-tlv.bin": {
      offset: 512 + payload.length,
      length: 28,
    },
    "tlv.bin": {
      offset: 512 + payload.length + 28,
      length: image.length - (512 + payload.length + 28),
    },
  });

  const outDir = await createTestTempDirectory("rea-mcuboot-out-");
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  const extracted = await extractArtifact({
    inputPath: path,
    inputFormat: "mcuboot",
    outputRoot: join(outDir, "out"),
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope,
  });
  const extractedPayload = await readFile(
    join(extracted.output_root, "payload.bin"),
  );
  expect(extractedPayload.equals(payload)).toBe(true);
});

it.each([
  {
    key: "an ECDSA P-384 key",
    algorithm: "sha384",
    digestType: 0x11,
    signatureType: 0x22,
    signature: "ecdsa-sig",
  },
  {
    key: "an Ed25519 key and --sha 512",
    algorithm: "sha512",
    digestType: 0x12,
    signatureType: 0x24,
    signature: "ed25519",
  },
] as const)(
  "reads the $algorithm key hash of an image signed with $key",
  async ({ algorithm, digestType, signatureType, signature }) => {
    const digest = createHash(algorithm)
      .update(buildMcubootImage({ omitUnprotectedTlv: true }))
      .digest();
    const keyhash = createHash(algorithm).update("mcuboot-signer").digest();
    const image = buildMcubootImage({
      includeSha256: false,
      unprotectedTlvs: [
        { type: digestType, value: digest },
        { type: 0x01, value: keyhash },
        { type: signatureType, value: Buffer.alloc(64, 0x5a) },
      ],
    });

    const path = await writeMcuboot(`${algorithm}.signed.bin`, image);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage).toMatchObject({ status: "complete" });
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "."),
    ).toMatchObject({
      format_metadata: {
        digests: [{ algorithm, status: "valid" }],
        signatures: [
          {
            algorithm: signature,
            keyhash: keyhash.toString("hex"),
            status: "unverified",
          },
        ],
      },
    });
  },
);

it("enforces SHA-256 integrity under fail and records mismatch under record-and-continue", async () => {
  const corrupted = buildMcubootImage({ corruptSha256: true });
  const path = await writeMcuboot("corrupt.bin", corrupted);

  const strictReader = new McubootArtifactReader(path, undefined, "fail");
  try {
    await expect(
      collectEntriesWithCoverage(strictReader),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
    });
  } finally {
    await strictReader.close();
  }

  const lenientReader = closedAfterTest(
    new McubootArtifactReader(path, undefined, "record-and-continue"),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(lenientReader);
  expect(entries.map((entry) => entry.path)).toEqual([
    "payload.bin",
    "tlv.bin",
  ]);
  expect(coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        expect.stringContaining(
          "MCUboot unprotected sha256 TLV does not match header + payload + protected TLVs",
        ),
      ],
    },
  ]);
  expect(lenientReader.formatMetadata()?.digests).toEqual([
    expect.objectContaining({
      area: "unprotected",
      algorithm: "sha256",
      status: "invalid",
    }),
  ]);
});

it("marks encrypted MCUboot payloads unavailable without leaking wrapped key bytes", async () => {
  const wrappedKey = Buffer.from(
    "deadbeefcafebabe0123456789abcdef0011223344556677",
    "hex",
  );
  const encryptedImage = buildMcubootImage({
    flags: 0x04, // IH_F_ENCRYPTED_AES128
    corruptSha256: true,
    unprotectedTlvs: [{ type: 0x31, value: wrappedKey }],
  });
  const path = await writeMcuboot("encrypted.bin", encryptedImage);

  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(JSON.stringify(snapshot)).not.toContain(wrappedKey.toString("hex"));

  const payloadOccurrence = snapshot.occurrences.find(
    (row) => row.logical_path === "payload.bin",
  );
  expect(payloadOccurrence).toMatchObject({
    encrypted: true,
    hash_status: "unavailable",
    artifact_id: null,
  });

  const reader = new McubootArtifactReader(path);
  try {
    const { entries } = await collectEntriesWithCoverage(reader);
    expect(reader.formatMetadata()).toMatchObject({
      encrypted: true,
      encryption_tlvs: ["enc-kw"],
      digests: [
        { algorithm: "sha256", status: "encrypted-unverified", computed: null },
      ],
    });
    await expect(reader.open(entries[0]!)).rejects.toMatchObject({
      reason: "unavailable",
      message: "Encrypted MCUboot member is unsupported: payload.bin",
    });
    const tlvBytes = await buffer(await reader.open(entries[1]!));
    expect(tlvBytes.byteLength).toBeGreaterThan(4);
  } finally {
    await reader.close();
  }

  const outDir = await createTestTempDirectory("rea-mcuboot-enc-out-");
  const resourceScope = closedAfterTest(new ArtifactResourceScope());
  await expect(
    extractArtifact({
      inputPath: path,
      inputFormat: "mcuboot",
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    }),
  ).rejects.toThrow(/encrypted/iu);
});

it.each([
  { name: "a flag and a key", flags: 0x04, keyed: true, tlvs: ["enc-kw"] },
  { name: "only a flag", flags: 0x04, keyed: false, tlvs: [] },
])(
  "extracts a plaintext payload whose image declares encryption with $name",
  async ({ flags, keyed, tlvs }) => {
    const payload = Buffer.from("plaintext firmware");
    const wrappedKey = Buffer.alloc(24, 0xa5);
    const path = await writeMcuboot(
      "clear.bin",
      buildMcubootImage({
        flags,
        payload,
        unprotectedTlvs: keyed ? [{ type: 0x31, value: wrappedKey }] : [],
      }),
    );

    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("complete");
    expect(JSON.stringify(snapshot)).not.toContain(wrappedKey.toString("hex"));
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "payload.bin"),
    ).toMatchObject({ encrypted: false, hash_status: "verified" });

    const reader = new McubootArtifactReader(path);
    try {
      const { entries, coverage } = await collectEntriesWithCoverage(reader);
      expect(coverage).toEqual([
        {
          status: "complete",
          limitations: [
            expect.stringContaining("payload.bin is stored unencrypted"),
          ],
        },
      ]);
      expect(reader.formatMetadata()).toMatchObject({
        encrypted: true,
        encryption_tlvs: tlvs,
        digests: [{ algorithm: "sha256", status: "valid" }],
      });
      const stored = await buffer(await reader.open(entries[0]!));
      expect(stored.equals(payload)).toBe(true);
    } finally {
      await reader.close();
    }

    const resourceScope = closedAfterTest(new ArtifactResourceScope());
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "mcuboot",
      outputRoot: join(path, "..", "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const written = await readFile(join(extracted.output_root, "payload.bin"));
    expect(written.equals(payload)).toBe(true);
  },
);

it.each<{ name: string; image: McubootImageFixture }>([
  { name: "no digest", image: { flags: 0x04, includeSha256: false } },
  {
    name: "a second digest that does not match",
    image: {
      flags: 0x04,
      unprotectedTlvs: [{ type: 0x12, value: Buffer.alloc(64) }],
    },
  },
  { name: "the flag that STM32 uses for OTFDEC", image: { flags: 0x08 } },
  { name: "both encryption flags", image: { flags: 0x0c } },
  {
    name: "a key without a flag",
    image: { unprotectedTlvs: [{ type: 0x31, value: Buffer.alloc(24) }] },
  },
])("keeps a payload encrypted with $name", async ({ image }) => {
  const path = await writeMcuboot("encrypted.bin", buildMcubootImage(image));
  const { coverage, occurrences } = await scanCanonicalArtifactInventory(path);
  expect(coverage.status).toBe("unknown");
  expect(
    occurrences.find((row) => row.logical_path === "payload.bin"),
  ).toMatchObject({ encrypted: true, hash_status: "unavailable" });
  const reader = new McubootArtifactReader(path);
  try {
    await collectEntriesWithCoverage(reader);
    for (const digest of reader.formatMetadata()!.digests)
      expect(digest).toMatchObject({
        status: "encrypted-unverified",
        computed: null,
      });
  } finally {
    await reader.close();
  }
});

it("lists a pure Ed25519 signature once and keeps its sig-pure flag as a TLV record", async () => {
  const digest = createHash("sha512")
    .update(buildMcubootImage({ omitUnprotectedTlv: true }))
    .digest();
  const image = buildMcubootImage({
    includeSha256: false,
    unprotectedTlvs: [
      { type: 0x12, value: digest },
      { type: 0x25, value: Buffer.of(1) },
      { type: 0x02, value: Buffer.alloc(44, 0x2a) },
      { type: 0x24, value: Buffer.alloc(64, 0x5a) },
    ],
  });
  const path = await writeMcuboot("pure.signed.bin", image);

  const snapshot = await scanCanonicalArtifactInventory(path);
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({
    format_metadata: {
      signatures: [{ type: 0x24, algorithm: "ed25519", length: 64 }],
      tlv_records: [
        { type: 0x12, type_name: "sha512" },
        { type: 0x25, type_name: "sig-pure", length: 1 },
        { type: 0x02, type_name: "pubkey" },
        { type: 0x24, type_name: "ed25519" },
      ],
    },
  });
});

it("distinguishes 0xff flash padding from non-erased swap-trailer bytes and bounds inline TLV records", async () => {
  const padded = buildMcubootImage({
    trailingBytes: Buffer.alloc(64, 0xff),
  });
  const paddedReader = new McubootArtifactReader(
    await writeMcuboot("padded.bin", padded),
  );
  try {
    const { coverage } = await collectEntriesWithCoverage(paddedReader);
    expect(coverage).toEqual([
      {
        status: "complete",
        limitations: [
          expect.stringContaining(
            "64 byte(s) of 0xff flash padding/trailer follow the MCUboot image",
          ),
        ],
      },
    ]);
    expect(paddedReader.formatMetadata()).toMatchObject({
      trailing_bytes: 64,
      trailing_erased_only: true,
    });
  } finally {
    await paddedReader.close();
  }

  const manyTlvs = Array.from(
    { length: MCUBOOT_INLINE_TLV_LIMIT + 7 },
    (_, i) => ({
      type: 0x80 + (i % 16),
      value: Buffer.from([i & 0xff]),
    }),
  );
  const padding = Buffer.alloc(64 * 1024 + 16, 0xff);
  const swapTrailer = Buffer.concat([
    padding,
    Buffer.from([0x77, 0xc2, 0x95, 0xf3]),
  ]);
  const swapImage = buildMcubootImage({
    includeSha256: false,
    unprotectedTlvs: manyTlvs,
    trailingBytes: swapTrailer,
  });
  const swapReader = closedAfterTest(
    new McubootArtifactReader(await writeMcuboot("swap.bin", swapImage)),
  );
  const { coverage } = await collectEntriesWithCoverage(swapReader);
  const imageEnd = swapImage.length - swapTrailer.length;
  const firstNonErased = imageEnd + padding.length;
  expect(coverage).toMatchObject([
    {
      status: "unknown",
      limitations: expect.arrayContaining([
        expect.stringContaining(
          `${String(swapTrailer.length)} trailing byte(s) starting at offset ${String(imageEnd)}`,
        ),
        expect.stringContaining(
          `first non-erased byte at file offset ${String(firstNonErased)}`,
        ),
      ]),
    },
  ]);
  expect(swapReader.formatMetadata()).toMatchObject({
    trailing_bytes: swapTrailer.length,
    trailing_erased_only: false,
    omitted_tlv_records: 7,
  });
  expect(swapReader.formatMetadata()?.tlv_records).toHaveLength(
    MCUBOOT_INLINE_TLV_LIMIT,
  );
});

it.each<readonly [string, number, (padding: Buffer) => void, number | null]>([
  ["0xff erased fill", 64, () => undefined, null],
  ["0x00 build fill", 64, (padding) => void padding.fill(0, 0, 32), null],
  ["no padding", 32, () => undefined, null],
  [
    "a value inside erased fill",
    64,
    (padding) => void padding.write("KEY", 4),
    36,
  ],
  [
    "a value after a zero start",
    64,
    (padding) => void padding.fill(0, 0, 31),
    63,
  ],
  [
    "a value in the first padding byte",
    64,
    (padding) => void padding.fill(0x41, 0, 1),
    32,
  ],
])(
  "accounts for MCUboot header padding: %s",
  async (_name, headerSize, mutate, firstOffset) => {
    const image = buildMcubootImage({ headerSize, includeSha256: false });
    mutate(image.subarray(32));
    const reader = closedAfterTest(
      new McubootArtifactReader(await writeMcuboot("padding.bin", image)),
    );
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map(({ path }) => path)).toEqual(["payload.bin", "tlv.bin"]);
    expect(coverage).toEqual([
      firstOffset === null
        ? { status: "complete", limitations: [] }
        : {
            status: "unknown",
            limitations: [
              `The 32 byte(s) between the MCUboot image_header and the payload are neither all 0x00 nor all 0xff, with the first byte that breaks the fill at file offset ${String(firstOffset)}. These bytes are not exposed as entries.`,
            ],
          },
    ]);
  },
);

it("fails a file cut inside the unprotected TLV info header", async () => {
  const cut = Buffer.concat([
    buildMcubootImage({ omitUnprotectedTlv: true }),
    Buffer.from([0x07, 0x69]),
  ]);
  const reader = closedAfterTest(
    new McubootArtifactReader(await writeMcuboot("short-tlv-info.bin", cut)),
  );
  await expect(collectEntriesWithCoverage(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "mcuboot",
      field: "image_tlv_info",
      offset: cut.length - 2,
      extent: { availableBytes: cut.length, requiredBytes: cut.length + 2 },
    },
  });
});

it("fails truncated payloads, truncated TLV areas, and inconsistent protected TLV sizes", async () => {
  const truncatedPayload = buildMcubootImage({
    declaredImageSize: 1024,
    omitUnprotectedTlv: true,
  });
  const r1 = new McubootArtifactReader(
    await writeMcuboot("short-payload.bin", truncatedPayload),
  );
  try {
    await expect(collectEntriesWithCoverage(r1)).rejects.toMatchObject({
      reason: "truncated",
    });
  } finally {
    await r1.close();
  }

  const full = buildMcubootImage();
  const r2 = new McubootArtifactReader(
    await writeMcuboot("short-tlv.bin", full.subarray(0, full.length - 6)),
  );
  try {
    await expect(collectEntriesWithCoverage(r2)).rejects.toMatchObject({
      reason: "truncated",
    });
  } finally {
    await r2.close();
  }

  const badProtectedTot = buildMcubootImage({
    protectedTlvs: [{ type: 0x50, value: Buffer.alloc(4) }],
  });
  badProtectedTot.writeUInt16LE(16, 10);
  const r3 = new McubootArtifactReader(
    await writeMcuboot("bad-prot.bin", badProtectedTot),
  );
  try {
    await expect(collectEntriesWithCoverage(r3)).rejects.toMatchObject({
      reason: "malformed",
    });
  } finally {
    await r3.close();
  }

  const badHdrSize = buildMcubootImage();
  badHdrSize.writeUInt16LE(16, 8);
  const r4 = new McubootArtifactReader(
    await writeMcuboot("bad-hdr.bin", badHdrSize),
  );
  try {
    await expect(collectEntriesWithCoverage(r4)).rejects.toMatchObject({
      reason: "malformed",
      parseFailure: {
        kind: "malformed",
        format: "mcuboot",
        offset: 8,
        field: "ih_hdr_size",
      },
    });
  } finally {
    await r4.close();
  }

  const badSha384 = buildMcubootImage({
    includeSha256: false,
    unprotectedTlvs: [
      { type: 0x11, value: Buffer.alloc(48, 0xee) },
      ...Array.from({ length: 16 }, () => ({
        type: 0x24,
        value: Buffer.alloc(0),
      })),
    ],
  });
  const r5Strict = new McubootArtifactReader(
    await writeMcuboot("bad-384.bin", badSha384),
    undefined,
    "fail",
  );
  try {
    await expect(collectEntriesWithCoverage(r5Strict)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
    });
  } finally {
    await r5Strict.close();
  }

  const r5Lenient = closedAfterTest(
    new McubootArtifactReader(
      await writeMcuboot("bad-384-lenient.bin", badSha384),
      undefined,
      "record-and-continue",
    ),
  );
  await collectEntriesWithCoverage(r5Lenient);
  const { summaryRootMetadata } =
    await import("../domain/analysisView/espFlashImageSummary.js");
  const meta = r5Lenient.formatMetadata()!;
  expect(meta.signatures).toHaveLength(16);
  const compact = summaryRootMetadata(meta);
  expect(compact).toMatchObject({
    kind: "mcuboot-summary",
    digest_count: 1,
    invalid_digest_count: 1,
    signature_count: 16,
    omitted_signatures: 8,
  });
  if (compact.kind === "mcuboot-summary") {
    expect(compact.signatures_sample).toHaveLength(8);
  }
});

it("reports a file cut inside the MCUboot magic as truncated", async () => {
  const magic = Buffer.from([0x3d, 0xb8, 0xf3]);
  for (const length of [1, 2, 3]) {
    const bytes = magic.subarray(0, length);
    expect(
      recognizeArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        espFlashLayout: false,
      }),
    ).toMatchObject({ state: "recognized", format: "mcuboot" });
    await expect(
      scanCanonicalArtifactInventory(
        await writeMcuboot(`cut-magic-${String(length)}.bin`, bytes),
      ),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "mcuboot",
        offset: 0,
        field: "image_header",
        extent: { availableBytes: length, requiredBytes: 32 },
      },
    });
  }
});

it("keeps MCUboot magic prefixes that are not the whole file unrecognized", () => {
  const complete = Buffer.from([0x3d, 0xb8, 0xf3]);
  expect(
    recognizeArtifactFormat({
      prefix: complete,
      fileSize: 64,
      espFlashLayout: false,
    })?.format,
  ).not.toBe("mcuboot");
  expect(
    recognizeArtifactFormat({
      prefix: Buffer.from([0x3d, 0xb9]),
      fileSize: 2,
      espFlashLayout: false,
    })?.format,
  ).not.toBe("mcuboot");
});
