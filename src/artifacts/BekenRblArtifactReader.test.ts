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
      raw_hash: { status: "valid" },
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
    integrityCheck: "image-checksum",
    field: "header_crc32",
  },
  {
    label: "payload CRC-32",
    override: { payloadCrc32: 0xbad0_0001 },
    integrityCheck: "image-checksum",
    field: "payload_crc32",
  },
  {
    label: "raw FNV-1a hash",
    override: { rawHash: 0x1234_5678 },
    integrityCheck: "declared-digest",
    field: "raw_hash",
  },
] as const)(
  "enforces $label integrity under fail and records mismatch under record-and-continue",
  async ({ override, integrityCheck, field }) => {
    const path = await writeRbl(
      `bad-${field}.rbl`,
      buildBekenRblImage(override),
    );
    const strict = new BekenRblArtifactReader(path, undefined, "fail");
    try {
      await expect(collectEntriesWithCoverage(strict)).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck,
      });
    } finally {
      await strict.close();
    }

    const lenient = new BekenRblArtifactReader(
      path,
      undefined,
      "record-and-continue",
    );
    try {
      const { coverage } = await collectEntriesWithCoverage(lenient);
      expect(coverage[0]?.status).toBe("unknown");
      expect(lenient.formatMetadata()?.[field].status).toBe("invalid");
    } finally {
      await lenient.close();
    }
  },
);

it("distinguishes erased 0xff trailing padding from non-erased trailing bytes", async () => {
  const erasedPath = await writeRbl(
    "erased-tail.rbl",
    buildBekenRblImage({ trailing: Buffer.alloc(32, 0xff) }),
  );
  const erasedReader = new BekenRblArtifactReader(erasedPath);
  try {
    const { coverage } = await collectEntriesWithCoverage(erasedReader);
    expect(coverage[0]?.status).toBe("complete");
    expect(erasedReader.formatMetadata()).toMatchObject({
      trailing_bytes: 32,
      trailing_erased_only: true,
    });
  } finally {
    await erasedReader.close();
  }

  const dataPath = await writeRbl(
    "data-tail.rbl",
    buildBekenRblImage({ trailing: Buffer.from([0xff, 0x01, 0xff]) }),
  );
  const dataReader = new BekenRblArtifactReader(dataPath);
  try {
    const { coverage } = await collectEntriesWithCoverage(dataReader);
    expect(coverage[0]?.status).toBe("unknown");
    expect(dataReader.formatMetadata()).toMatchObject({
      trailing_bytes: 3,
      trailing_erased_only: false,
    });
  } finally {
    await dataReader.close();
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
