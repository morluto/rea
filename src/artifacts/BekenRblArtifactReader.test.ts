import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";

import { BekenRblArtifactReader } from "./BekenRblArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { buildBekenRblImage } from "../domain/firmware/bekenRbl.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  collectArtifactTraversal,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";

const writeRbl = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-beken-rbl-", name, bytes);

it("inventories and extracts a plain Beken RBL firmware image", async () => {
  const payload = Buffer.from([
    0x00, 0x80, 0x00, 0x20, 0x41, 0x00, 0x00, 0x00, 0x70, 0x47, 0x00, 0xbf,
  ]);
  const image = buildBekenRblImage({
    timestamp: 1_712_345_678,
    name: "app",
    version: "1.23",
    sn: "BK7231T-SN01",
    payload,
    rawHash: 0x431e_b6b4,
  });
  const path = await writeRbl("app.rbl", image);

  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("beken-rbl");
  expect(snapshot.coverage).toMatchObject({
    scope: "container-entries",
    status: "complete",
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "beken-rbl",
      algo: 0,
      encryption: "none",
      encryption_id: 0,
      compression: "none",
      compression_id: 0,
      unknown_algo_bits: 0,
      encrypted: false,
      compressed: false,
      timestamp: 1_712_345_678,
      name: "app",
      version: "1.23",
      sn: "BK7231T-SN01",
      size_raw: payload.length,
      size_package: payload.length,
      header_crc32: { status: "valid" },
      payload_crc32: { status: "valid" },
      raw_hash: {
        declared: 0x431e_b6b4,
        computed: 0x431e_b6b4,
        status: "valid",
      },
      trailing_bytes: 0,
      trailing_erased_only: true,
    },
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "payload.bin"),
  ).toMatchObject({
    source_location: { offset: 96, length: payload.length },
    encrypted: false,
    format_metadata: {
      kind: "beken-rbl-entry",
      role: "payload",
      encryption: "none",
      compression: "none",
      raw_size: payload.length,
    },
  });

  const outDir = await createTestTempDirectory("rea-beken-rbl-out-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "beken-rbl",
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const extractedPayload = await readFile(
      join(extracted.output_root, "payload.bin"),
    );
    expect(extractedPayload.equals(payload)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("handles padded plain images and zero-byte payloads", async () => {
  const paddedPayload = Buffer.concat([
    Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]),
    Buffer.alloc(12, 0xff),
  ]);
  const paddedPath = await writeRbl(
    "padded-plain.rbl",
    buildBekenRblImage({
      payload: paddedPayload,
      rawSize: 4,
      packageSize: 16,
    }),
  );
  const paddedReader = new BekenRblArtifactReader(paddedPath);
  try {
    const { entries, coverage } =
      await collectEntriesWithCoverage(paddedReader);
    expect(entries.map((entry) => entry.path)).toEqual(["payload.bin"]);
    expect(coverage).toEqual([
      {
        status: "complete",
        limitations: [
          expect.stringContaining(
            "12 trailing padding byte(s) beyond size_raw",
          ),
        ],
      },
    ]);
    expect(paddedReader.formatMetadata()).toMatchObject({
      size_raw: 4,
      size_package: 16,
      raw_hash: { status: "valid" },
      payload_crc32: { status: "valid" },
    });
  } finally {
    await paddedReader.close();
  }

  const emptyPath = await writeRbl(
    "empty-payload.rbl",
    buildBekenRblImage({ payload: Buffer.alloc(0) }),
  );
  const emptySnapshot = await scanCanonicalArtifactInventory(emptyPath);
  expect(emptySnapshot.coverage.status).toBe("complete");
  expect(
    emptySnapshot.occurrences.find((row) => row.logical_path === "payload.bin"),
  ).toMatchObject({ source_location: { offset: 96, length: 0 } });
});

it("streams multi-chunk payloads (> 64 KiB) with rawSize ending inside a later chunk", async () => {
  const payload = Buffer.from(
    Array.from({ length: 140_000 }, (_, i) => (i * 31 + 17) & 0xff),
  );
  const path = await writeRbl(
    "multi-chunk.rbl",
    buildBekenRblImage({
      payload,
      rawSize: 100_000,
      packageSize: 140_000,
      payloadCrc32: 0x4c94_e279,
      rawHash: 0x9612_1585,
    }),
  );

  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.integrity_contradictions).toEqual([]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    hash_status: "verified",
    format_metadata: {
      size_raw: 100_000,
      size_package: 140_000,
      header_crc32: { status: "valid" },
      payload_crc32: {
        declared: 0x4c94_e279,
        computed: 0x4c94_e279,
        status: "valid",
      },
      raw_hash: {
        declared: 0x9612_1585,
        computed: 0x9612_1585,
        status: "valid",
      },
    },
  });

  const outDir = await createTestTempDirectory("rea-beken-rbl-multi-out-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "beken-rbl",
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const extractedPayload = await readFile(
      join(extracted.output_root, "payload.bin"),
    );
    expect(extractedPayload.equals(payload)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it.each([
  { compressionId: 1, compression: "gzip", expectedCoverage: "complete" },
  { compressionId: 2, compression: "quicklz", expectedCoverage: "complete" },
  { compressionId: 3, compression: "fastlz", expectedCoverage: "complete" },
  { compressionId: 9, compression: "unknown", expectedCoverage: "unknown" },
] as const)(
  "exposes $compression compressed payloads as payload.stored without decompressing",
  async ({ compressionId, compression, expectedCoverage }) => {
    const compressedBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad]);
    const path = await writeRbl(
      `${compression}.rbl`,
      buildBekenRblImage({
        compressionId,
        payload: compressedBytes,
        rawSize: 512,
      }),
    );
    const reader = new BekenRblArtifactReader(path);
    try {
      const { entries, coverage } = await collectEntriesWithCoverage(reader);
      expect(entries.map((entry) => entry.path)).toEqual(["payload.stored"]);
      expect(entries[0]?.encrypted).toBe(false);
      expect(entries[0]?.compressedSize).toBe(compressedBytes.length);
      expect(coverage[0]?.status).toBe(expectedCoverage);
      expect(reader.formatMetadata()).toMatchObject({
        compression,
        compressed: true,
        encrypted: false,
        payload_crc32: { status: "valid" },
        raw_hash: { status: "compressed-unverified", computed: null },
      });
      const stored = await buffer(await reader.open(entries[0]!));
      expect(stored.equals(compressedBytes)).toBe(true);
    } finally {
      await reader.close();
    }
  },
);

it.each([
  { encryptionId: 1, encryption: "xor" },
  { encryptionId: 2, encryption: "aes256" },
  { encryptionId: 5, encryption: "unknown" },
] as const)(
  "marks $encryption encrypted payloads unavailable and refuses extraction",
  async ({ encryptionId, encryption }) => {
    const ciphertext = Buffer.alloc(32, 0x55);
    const path = await writeRbl(
      `${encryption}.rbl`,
      buildBekenRblImage({ encryptionId, payload: ciphertext }),
    );
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "payload.stored"),
    ).toMatchObject({
      encrypted: true,
      hash_status: "unavailable",
      artifact_id: null,
    });

    const reader = new BekenRblArtifactReader(path);
    try {
      const { entries } = await collectEntriesWithCoverage(reader);
      expect(reader.formatMetadata()).toMatchObject({
        encryption,
        encrypted: true,
        payload_crc32: { status: "valid" },
        raw_hash: { status: "encrypted-unverified", computed: null },
      });
      await expect(reader.open(entries[0]!)).rejects.toMatchObject({
        reason: "unavailable",
        message: "Encrypted Beken RBL member is unsupported: payload.stored",
      });
    } finally {
      await reader.close();
    }

    const outDir = await createTestTempDirectory("rea-beken-rbl-enc-out-");
    const resourceScope = new ArtifactResourceScope();
    try {
      await expect(
        extractArtifact({
          inputPath: path,
          inputFormat: "beken-rbl",
          outputRoot: join(outDir, "out"),
          environment: process.env,
          integrityPolicy: "fail",
          resourceScope,
        }),
      ).rejects.toThrow(/encrypted/iu);
    } finally {
      await resourceScope.close();
    }
  },
);

it("reports combined gzip and aes256 payloads as encrypted-unverified and refuses extraction", async () => {
  const ciphertext = Buffer.alloc(32, 0x7a);
  const path = await writeRbl(
    "gzip-aes256.rbl",
    buildBekenRblImage({
      encryptionId: 2,
      compressionId: 1,
      payload: ciphertext,
      rawSize: 256,
    }),
  );
  const reader = new BekenRblArtifactReader(path);
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map((entry) => entry.path)).toEqual(["payload.stored"]);
    expect(entries[0]?.encrypted).toBe(true);
    expect(coverage[0]?.status).toBe("unknown");
    expect(reader.formatMetadata()).toMatchObject({
      encryption: "aes256",
      compression: "gzip",
      encrypted: true,
      compressed: true,
      payload_crc32: { status: "valid" },
      raw_hash: { status: "encrypted-unverified", computed: null },
    });
    await expect(reader.open(entries[0]!)).rejects.toMatchObject({
      reason: "unavailable",
      message: "Encrypted Beken RBL member is unsupported: payload.stored",
    });
  } finally {
    await reader.close();
  }
});

it("reports unknown upper algo bits as unverified with unknown coverage", async () => {
  const path = await writeRbl(
    "unknown-bits.rbl",
    buildBekenRblImage({ unknownAlgoBits: 0x0040 }),
  );
  const reader = new BekenRblArtifactReader(path);
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map((entry) => entry.path)).toEqual(["payload.stored"]);
    expect(coverage[0]?.status).toBe("unknown");
    expect(reader.formatMetadata()).toMatchObject({
      unknown_algo_bits: 0x0040,
      raw_hash: { status: "unverified", computed: null },
    });
  } finally {
    await reader.close();
  }
});

it.each([
  {
    label: "header CRC-32",
    override: { headerCrc32: 0xdead_beef },
    field: "header_crc32",
    expectedDetails: {
      logicalPath: ".",
      algorithm: "crc32",
      declaredCrc32: "deadbeef",
    },
    expectedContradiction: {
      logical_path: ".",
      algorithm: "crc32",
      declared_crc32: "deadbeef",
      trust: "observed-untrusted",
    },
  },
  {
    label: "payload CRC-32",
    override: { payloadCrc32: 0xbad0_0001 },
    field: "payload_crc32",
    expectedDetails: {
      logicalPath: ".",
      algorithm: "crc32",
      declaredCrc32: "bad00001",
    },
    expectedContradiction: {
      logical_path: ".",
      algorithm: "crc32",
      declared_crc32: "bad00001",
      trust: "observed-untrusted",
    },
  },
  {
    label: "raw FNV-1a hash",
    override: { rawHash: 0x1234_5678 },
    field: "raw_hash",
    expectedDetails: {
      logicalPath: ".",
      algorithm: "fnv1a-32",
      declaredFnv1a32: "12345678",
    },
    expectedContradiction: {
      logical_path: ".",
      algorithm: "fnv1a-32",
      declared_fnv1a32: "12345678",
      trust: "observed-untrusted",
    },
  },
] as const)(
  "enforces $label integrity under fail and reports shared contradiction under record-and-continue",
  async ({ override, field, expectedDetails, expectedContradiction }) => {
    const path = await writeRbl(
      `bad-${field}.rbl`,
      buildBekenRblImage(override),
    );
    await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
      details: expectedDetails,
    });

    const snapshot = await scanCanonicalArtifactInventory(path, {
      integrity: "record-and-continue",
    });
    expect(snapshot.coverage.status).toBe("complete");
    const root = snapshot.occurrences.find((row) => row.logical_path === ".");
    expect(root).toMatchObject({
      hash_status: "mismatched",
      format_metadata: { [field]: { status: "invalid" } },
    });
    expect(snapshot.integrity_contradictions).toEqual([
      expect.objectContaining({
        ...expectedContradiction,
        occurrence_id: root?.occurrence_id,
      }),
    ]);
  },
);

it("reports multiple simultaneous checksum and raw-hash contradictions without losing any", async () => {
  const path = await writeRbl(
    "multi-bad.rbl",
    buildBekenRblImage({
      headerCrc32: 0xdead_beef,
      payloadCrc32: 0xbad0_0001,
      rawHash: 0x1234_5678,
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path, {
    integrity: "record-and-continue",
  });
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    hash_status: "mismatched",
    format_metadata: {
      header_crc32: { status: "invalid" },
      payload_crc32: { status: "invalid" },
      raw_hash: { status: "invalid" },
    },
  });
  expect(snapshot.integrity_contradictions).toHaveLength(3);
  expect(snapshot.integrity_contradictions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        algorithm: "crc32",
        declared_crc32: "deadbeef",
      }),
      expect.objectContaining({
        algorithm: "crc32",
        declared_crc32: "bad00001",
      }),
      expect.objectContaining({
        algorithm: "fnv1a-32",
        declared_fnv1a32: "12345678",
      }),
    ]),
  );

  const outDir = await createTestTempDirectory("rea-beken-rbl-multi-bad-out-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "beken-rbl",
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "record-and-continue",
      resourceScope,
    });
    expect(extracted.artifacts).toHaveLength(1);
    expect(extracted.artifacts[0]?.relative_path).toBe("payload.bin");
    expect(extracted.integrity_contradictions).toHaveLength(3);
    expect(
      extracted.integrity_contradictions.every(
        (contradiction) => contradiction.logical_path === ".",
      ),
    ).toBe(true);
    expect(extracted.limitations).toContain(
      "The container contradicts its declared integrity metadata; every extracted file is observed-untrusted.",
    );
    expect(
      extracted.limitations.some((line) =>
        /extracted file\(s\) contradict declared integrity metadata/iu.test(
          line,
        ),
      ),
    ).toBe(false);
  } finally {
    await resourceScope.close();
  }
});

it("distinguishes erased 0xff trailing padding from mixed tails including past 64 KiB", async () => {
  const erasedPath = await writeRbl(
    "erased-tail.rbl",
    buildBekenRblImage({ trailing: Buffer.alloc(70_000, 0xff) }),
  );
  const erasedReader = new BekenRblArtifactReader(erasedPath);
  try {
    const { coverage } = await collectEntriesWithCoverage(erasedReader);
    expect(coverage[0]?.status).toBe("complete");
    expect(erasedReader.formatMetadata()).toMatchObject({
      trailing_bytes: 70_000,
      trailing_erased_only: true,
    });
  } finally {
    await erasedReader.close();
  }

  const mixedShortPath = await writeRbl(
    "data-tail.rbl",
    buildBekenRblImage({ trailing: Buffer.from([0xff, 0x01, 0xff]) }),
  );
  const mixedShortReader = new BekenRblArtifactReader(mixedShortPath);
  try {
    const { coverage } = await collectEntriesWithCoverage(mixedShortReader);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining(
            "3 trailing byte(s) containing non-erased data follow the Beken RBL package",
          ),
        ],
      },
    ]);
    expect(mixedShortReader.formatMetadata()).toMatchObject({
      trailing_bytes: 3,
      trailing_erased_only: false,
    });
  } finally {
    await mixedShortReader.close();
  }

  const mixedLate = Buffer.alloc(70_000, 0xff);
  mixedLate[66_000] = 0x42;
  const mixedLatePath = await writeRbl(
    "late-non-erased-tail.rbl",
    buildBekenRblImage({ trailing: mixedLate }),
  );
  const mixedLateReader = new BekenRblArtifactReader(mixedLatePath);
  try {
    const { coverage } = await collectEntriesWithCoverage(mixedLateReader);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          expect.stringContaining(
            "70000 trailing byte(s) containing non-erased data follow the Beken RBL package",
          ),
        ],
      },
    ]);
    expect(mixedLateReader.formatMetadata()).toMatchObject({
      trailing_bytes: 70_000,
      trailing_erased_only: false,
    });
  } finally {
    await mixedLateReader.close();
  }
});

it("fails truncated headers, cut magic, and truncated payloads", async () => {
  const cutMagic = Buffer.from([0x52, 0x42, 0x4c]);
  expect(
    recognizeArtifactFormat({
      prefix: cutMagic,
      fileSize: cutMagic.length,
      espFlashLayout: false,
    }),
  ).toMatchObject({ state: "recognized", format: "beken-rbl" });
  await expect(
    scanCanonicalArtifactInventory(await writeRbl("cut-magic.rbl", cutMagic)),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "beken-rbl",
      offset: 0,
      field: "rbl_header",
      extent: { availableBytes: 3, requiredBytes: 96 },
    },
  });

  const full = buildBekenRblImage({ payload: Buffer.alloc(64, 0x11) });
  const truncatedReader = new BekenRblArtifactReader(
    await writeRbl("short-payload.rbl", full.subarray(0, 96 + 20)),
  );
  try {
    await expect(
      collectEntriesWithCoverage(truncatedReader),
    ).rejects.toMatchObject({
      reason: "truncated",
    });
  } finally {
    await truncatedReader.close();
  }
});

it("cancels cleanly when an abort signal is already aborted", async () => {
  const path = await writeRbl("cancel.rbl", buildBekenRblImage());
  const controller = new AbortController();
  controller.abort(new Error("cancelled by test"));
  const reader = new BekenRblArtifactReader(path);
  try {
    await expect(
      collectArtifactTraversal(reader.entries(controller.signal)),
    ).rejects.toMatchObject({ reason: "cancelled" });
  } finally {
    await reader.close();
  }
});
