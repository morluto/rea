import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  MatterOtaArtifactReader,
  ZigbeeOtaArtifactReader,
} from "./OtaImageArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT } from "../domain/firmware/zigbeeOta.js";
import { MATTER_OTA_DIGEST_ALGORITHMS } from "../domain/firmware/matterOta.js";
import {
  buildMatterOtaImage,
  buildZigbeeOtaFile,
} from "../domain/firmware/otaImage.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const writeOta = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-ota-", name, bytes);

const extractOne = async (
  path: string,
  inputFormat: "zigbee-ota" | "matter-ota",
  member: string,
): Promise<Buffer> => {
  const outDir = await createTestTempDirectory("rea-ota-out-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat,
      outputRoot: join(outDir, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    return await readFile(join(extracted.output_root, member));
  } finally {
    await resourceScope.close();
  }
};

it("inventories and extracts every sub-element of a signed Zigbee OTA file", async () => {
  const image = Buffer.from("EBL vendor image");
  const signature = Buffer.alloc(50, 0x5a);
  const file = buildZigbeeOtaFile({
    manufacturerCode: 0x1002,
    imageType: 0x0001,
    fileVersion: 0x0000_0101,
    headerString: "REA dimmer",
    hardwareVersions: [1, 2],
    subElements: [
      { tag: 0x0000, value: image },
      { tag: 0x0001, value: signature },
      { tag: 0xf00a, value: Buffer.from([1, 2, 3]) },
    ],
  });
  const path = await writeOta("dimmer.ota", file);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("zigbee-ota");
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "zigbee-ota",
      manufacturer_code: 0x1002,
      image_type: 1,
      image_type_name: null,
      file_version: 0x101,
      stack_version_name: "zigbee-pro",
      header_string: "REA dimmer",
      header_length: 60,
      total_image_size: file.length,
      minimum_hardware_version: 1,
      maximum_hardware_version: 2,
      upgrade_file_destination: null,
      trailing_bytes: 0,
      sub_element_count: 3,
      omitted_sub_elements: 0,
    },
  });
  const regions = Object.fromEntries(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.source_location]),
  );
  expect(regions).toEqual({
    "0-upgrade-image.bin": { offset: 66, length: image.length },
    "1-ecdsa-signature-suite-1.bin": {
      offset: 66 + image.length + 6,
      length: signature.length,
    },
    "2-manufacturer-specific-0xf00a.bin": {
      offset: 66 + image.length + 6 + signature.length + 6,
      length: 3,
    },
  });
  expect(
    (await extractOne(path, "zigbee-ota", "0-upgrade-image.bin")).equals(image),
  ).toBe(true);
});

it("bounds inline Zigbee sub-elements and records trailing bytes as unknown coverage", async () => {
  const count = ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT + 2;
  const file = buildZigbeeOtaFile({
    subElements: Array.from({ length: count }, () => ({
      tag: 0xf000,
      value: Buffer.from([0]),
    })),
    trailing: Buffer.alloc(5),
  });
  const reader = new ZigbeeOtaArtifactReader(await writeOta("many.ota", file));
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries).toHaveLength(count);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining("5 byte(s) follow")],
      },
    ]);
    expect(reader.formatMetadata()).toMatchObject({
      sub_element_count: count,
      omitted_sub_elements: 2,
      trailing_bytes: 5,
    });
    expect(reader.formatMetadata()?.sub_elements).toHaveLength(
      ZIGBEE_OTA_INLINE_SUB_ELEMENT_LIMIT,
    );
  } finally {
    await reader.close();
  }
});

it.each([
  {
    label: "header bytes past the known fields",
    options: { extraHeaderBytes: 3 },
    metadata: { header_string: "REA test OTA", unparsed_header_bytes: 3 },
    limitation: "declares 3 byte(s) beyond",
  },
  {
    label: "bytes after the header string",
    options: { headerString: "REA\0\0hidden" },
    metadata: { header_string: "REA", unparsed_header_bytes: 0 },
    limitation: "starting at file offset 25",
  },
  {
    label: "reserved field-control bits",
    options: { fieldControl: 0x0008 },
    metadata: { unknown_field_control: 0x0008, unparsed_header_bytes: 0 },
    limitation: "reserved bit(s) 0x0008",
  },
])("reports Zigbee $label as unknown coverage", async (row) => {
  const reader = new ZigbeeOtaArtifactReader(
    await writeOta("extended.ota", buildZigbeeOtaFile(row.options)),
  );
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map((entry) => entry.path)).toEqual(["0-upgrade-image.bin"]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining(row.limitation)],
      },
    ]);
    expect(reader.formatMetadata()).toMatchObject(row.metadata);
  } finally {
    await reader.close();
  }
});

it("fails Zigbee files shorter than their declared total image size", async () => {
  const file = buildZigbeeOtaFile();
  const reader = new ZigbeeOtaArtifactReader(
    await writeOta("short.ota", file.subarray(0, file.length - 4)),
  );
  try {
    await expect(collectEntriesWithCoverage(reader)).rejects.toMatchObject({
      reason: "truncated",
    });
  } finally {
    await reader.close();
  }
});

it("inventories a Matter OTA image, verifies its digest and extracts the payload", async () => {
  const payload = Buffer.from("matter application payload");
  const file = buildMatterOtaImage({
    vendorId: 0xfff1,
    productId: 0x8001,
    softwareVersion: 3,
    softwareVersionString: "3.0",
    payload,
    releaseNotesUrl: "https://example.invalid/3.0",
  });
  const path = await writeOta("light.ota", file);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("matter-ota");
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  const digest = createHash("sha256").update(payload).digest("hex");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "matter-ota",
      vendor_id: 0xfff1,
      product_id: 0x8001,
      software_version: 3,
      software_version_string: "3.0",
      payload_size: payload.length,
      min_applicable_software_version: null,
      release_notes_url: "https://example.invalid/3.0",
      image_digest_type: 1,
      image_digest_algorithm: "sha-256",
      image_digest: digest,
      computed_digest: digest,
      digest_status: "valid",
      trailing_bytes: 0,
    },
  });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "payload.bin")
      ?.source_location,
  ).toEqual({ offset: file.length - payload.length, length: payload.length });
  expect(
    (await extractOne(path, "matter-ota", "payload.bin")).equals(payload),
  ).toBe(true);
});

it("preserves release-note spelling without retaining authentication", async () => {
  const image = buildMatterOtaImage({
    releaseNotesUrl:
      "https://fixture-user:fixture-password@EXAMPLE.invalid/a/../notes?password=keep#part",
  });
  const path = await writeOta("release-notes.ota", image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      release_notes_url:
        "https://EXAMPLE.invalid/a/../notes?password=keep#part",
      release_notes_url_credentials_redacted: true,
    },
  });
  expect(JSON.stringify(snapshot)).not.toContain(
    "fixture-user:fixture-password",
  );
});

it("checks truncated SHA-256 digests by their leading bytes", async () => {
  const payload = Buffer.from("short digest payload");
  const file = buildMatterOtaImage({
    payload,
    digestType: 2,
    digest: createHash("sha256").update(payload).digest().subarray(0, 16),
  });
  const reader = new MatterOtaArtifactReader(await writeOta("short.ota", file));
  try {
    await collectEntriesWithCoverage(reader);
    expect(reader.formatMetadata()).toMatchObject({
      image_digest_algorithm: "sha-256-128",
      digest_status: "valid",
    });
  } finally {
    await reader.close();
  }
});

it.each(
  Object.entries(MATTER_OTA_DIGEST_ALGORITHMS).map(
    ([type, algorithm]) => [algorithm.name, Number(type), algorithm] as const,
  ),
)(
  "applies the integrity policy to a wrong %s image digest",
  async (name, digestType, { nodeAlgorithm, bytes }) => {
    const payload = Buffer.from("matter payload with a wrong digest");
    const path = await writeOta(
      "corrupt.ota",
      buildMatterOtaImage({
        payload,
        digestType,
        digest: Buffer.alloc(bytes, 0xaa),
      }),
    );
    const declared = "aa".repeat(bytes);
    const observed = createHash(nodeAlgorithm)
      .update(payload)
      .digest("hex")
      .slice(0, bytes * 2);
    await expect(
      scanCanonicalArtifactInventory(path, { integrity: "fail" }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "declared-digest",
    });

    const snapshot = await scanCanonicalArtifactInventory(path, {
      integrity: "record-and-continue",
    });
    const contradiction = expect.objectContaining({
      logical_path: ".",
      algorithm: name,
      declared_digest: declared,
      observed_digest: observed,
      trust: "observed-untrusted",
    });
    expect(snapshot.integrity_contradictions).toEqual([contradiction]);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "."),
    ).toMatchObject({
      hash_status: "mismatched",
      format_metadata: { digest_status: "invalid" },
    });

    const directory = await createTestTempDirectory("rea-ota-corrupt-");
    const resourceScope = new ArtifactResourceScope();
    try {
      const extracted = await extractArtifact({
        inputPath: path,
        inputFormat: "matter-ota",
        outputRoot: join(directory, "out"),
        environment: process.env,
        integrityPolicy: "record-and-continue",
        resourceScope,
      });
      expect(extracted.integrity_contradictions).toEqual([contradiction]);
      expect(
        (await readFile(join(extracted.output_root, "payload.bin"))).equals(
          payload,
        ),
      ).toBe(true);
    } finally {
      await resourceScope.close();
    }
  },
);

it.each([
  {
    label: "unknown context tags",
    field: { tag: 12, uint: 1 },
    metadata: { unknown_header_tags: [12], non_context_header_fields: 0 },
    limitation: "context tag(s) 12",
  },
  {
    label: "profile-tagged fields",
    field: { tag: 0, raw: Buffer.from([0x44, 1, 0, 7]) },
    metadata: { unknown_header_tags: [], non_context_header_fields: 1 },
    limitation: "1 field(s) without a context tag",
  },
])("reports Matter $label as unknown coverage", async (row) => {
  const reader = new MatterOtaArtifactReader(
    await writeOta(
      "extended.ota",
      buildMatterOtaImage({ extraFields: [row.field] }),
    ),
  );
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(entries.map((entry) => entry.path)).toEqual(["payload.bin"]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining(row.limitation)],
      },
    ]);
    expect(reader.formatMetadata()).toMatchObject({
      digest_status: "valid",
      ...row.metadata,
    });
  } finally {
    await reader.close();
  }
});

it("leaves an unknown Matter digest type unchecked", async () => {
  const reader = new MatterOtaArtifactReader(
    await writeOta(
      "unknown-digest.ota",
      buildMatterOtaImage({ digestType: 200, digest: Buffer.alloc(5) }),
    ),
  );
  try {
    const { coverage } = await collectEntriesWithCoverage(reader);
    expect(coverage).toEqual([
      {
        status: "complete",
        limitations: [expect.stringContaining("ImageDigestType 200")],
      },
    ]);
    expect(reader.formatMetadata()).toMatchObject({
      image_digest_algorithm: null,
      computed_digest: null,
      digest_status: "unsupported-algorithm",
    });
  } finally {
    await reader.close();
  }
});

it("fails Matter images that are truncated or whose sizes disagree", async () => {
  const file = buildMatterOtaImage();
  for (const [name, bytes, reason] of [
    ["truncated.ota", file.subarray(0, file.length - 3), "truncated"],
    [
      "size-mismatch.ota",
      buildMatterOtaImage({ declaredPayloadSize: 4 }),
      "malformed",
    ],
  ] as const) {
    const reader = new MatterOtaArtifactReader(await writeOta(name, bytes));
    try {
      await expect(collectEntriesWithCoverage(reader)).rejects.toMatchObject({
        reason,
      });
    } finally {
      await reader.close();
    }
  }
});

it("refuses a Zigbee walk past artifact_limits.zigbee_ota.sub_element_count", async () => {
  const path = await writeOta(
    "zero-length.ota",
    buildZigbeeOtaFile({
      subElements: Array.from({ length: 4 }, () => ({
        tag: 0xf000,
        value: Buffer.alloc(0),
      })),
    }),
  );
  const refused = new ZigbeeOtaArtifactReader(path, undefined, {
    sub_element_count: 3,
  });
  try {
    await expect(collectEntriesWithCoverage(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.zigbee_ota.sub_element_count",
        effective_value: 3,
        unit: "count",
        update_mode: "parameter",
      },
    });
  } finally {
    await refused.close();
  }
  const raised = new ZigbeeOtaArtifactReader(path, undefined, {
    sub_element_count: 4,
  });
  try {
    const { entries } = await collectEntriesWithCoverage(raised);
    expect(entries).toHaveLength(4);
  } finally {
    await raised.close();
  }
});

it("refuses a declared Matter header past artifact_limits.matter_ota.header_bytes before reading it", async () => {
  const padding = Buffer.alloc(2 * 1024 * 1024);
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32LE(padding.length, 0);
  const file = buildMatterOtaImage({
    extraFields: [
      {
        tag: 20,
        raw: Buffer.concat([Buffer.from([0x32, 20]), lengthBytes, padding]),
      },
    ],
  });
  const declaredHeaderBytes = file.readUInt32LE(12);
  const path = await writeOta("large-header.ota", file);
  const refused = new MatterOtaArtifactReader(path);
  try {
    await expect(collectEntriesWithCoverage(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.matter_ota.header_bytes",
        effective_value: 1024 * 1024,
        required_value: declaredHeaderBytes,
        unit: "bytes",
      },
    });
  } finally {
    await refused.close();
  }
  const raised = new MatterOtaArtifactReader(path, undefined, {
    header_bytes: declaredHeaderBytes,
  });
  try {
    const { entries } = await collectEntriesWithCoverage(raised);
    expect(entries.map((entry) => entry.path)).toEqual(["payload.bin"]);
  } finally {
    await raised.close();
  }
});
