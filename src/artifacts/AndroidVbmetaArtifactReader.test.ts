import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { expect, it, vi } from "vitest";

import { sha256Hex } from "../kernel/sha256Hex.js";
import { DEFAULT_ANDROID_VBMETA_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { ANDROID_VBMETA_LIMITATIONS } from "../domain/firmware/androidVbmeta.js";
import {
  ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
  SAMPLE_CHAIN_PARTITION,
  SAMPLE_PUBLIC_KEY,
  SAMPLE_PUBLIC_KEY_METADATA,
  androidVbmetaDescriptorCountOverflow,
  androidVbmetaMalformedLaterDescriptor,
  androidVbmetaRefusals,
  buildAndroidVbmeta,
  sampleAndroidVbmeta,
} from "../domain/firmware/androidVbmeta.fixture.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { artifactReaderLifecycleCases } from "../../tests/fixtures/artifactReaderLifecycle.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { AndroidVbmetaArtifactReader } from "./AndroidVbmetaArtifactReader.js";

const collect = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

const listEntries = async (
  reader: AndroidVbmetaArtifactReader,
): Promise<unknown[]> => {
  const entries: unknown[] = [];
  for await (const entry of reader.entries()) entries.push(entry);
  return entries;
};

const writeCarrier = async (name: string, bytes: Buffer): Promise<string> => {
  const directory = await createTestTempDirectory("rea-android-vbmeta-");
  const path = join(directory, name);
  await writeFile(path, bytes);
  return path;
};

it("classifies AVB0 by content and leaves an AVBf footer alone", () => {
  expect(
    classifyArtifactBytesAtPath("notes.txt", sampleAndroidVbmeta()),
  ).toEqual({ kind: "container", format: "android-vbmeta" });
  expect(classifyArtifactBytesAtPath("boot.img", Buffer.from("AVB0"))).toEqual({
    kind: "container",
    format: "android-vbmeta",
  });
  expect(classifyArtifactBytesAtPath("boot.img", Buffer.from("AVBf"))).toEqual({
    kind: "resource",
    format: "file",
  });
});

it("reports unknown coverage and retains tentative facts for an unsupported major version", async () => {
  const bytes = sampleAndroidVbmeta().subarray(0, -4);
  bytes.writeUInt32BE(2, 4);
  const path = await writeCarrier("vbmeta.img", bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    required_libavb_version_major: 2,
    descriptor_failure: null,
    descriptors: expect.arrayContaining([
      expect.objectContaining({ tag_name: "CHAIN_PARTITION" }),
    ]),
  });
  expect(snapshot.occurrences.map((row) => row.logical_path)).toContain(
    "public_key",
  );
});

it("reports unknown coverage for a chain partition with rollback index location 0", async () => {
  const bytes = sampleAndroidVbmeta().subarray(0, -4);
  const chainLocation = bytes.indexOf(
    Buffer.from([0, 0, 0, 2, 0, 0, 0, SAMPLE_CHAIN_PARTITION.length]),
  );
  expect(chainLocation).toBeGreaterThan(0);
  bytes.writeUInt32BE(0, chainLocation);
  const path = await writeCarrier("vbmeta.img", bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    descriptor_failure: {
      field: "rollback index location",
      offset: chainLocation,
    },
  });
  const descriptors =
    root?.format_metadata?.kind === "android-vbmeta"
      ? root.format_metadata.descriptors
      : [];
  expect(descriptors).toHaveLength(4);
  expect(
    descriptors.some(({ tag_name }) => tag_name === "CHAIN_PARTITION"),
  ).toBe(false);
});

it("inventories stored ranges and matches the chain key digest", async () => {
  const bytes = sampleAndroidVbmeta();
  const path = await writeCarrier("vbmeta.img", bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("android-vbmeta");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations.join(" ")).toContain(
    `4 byte(s) starting at offset ${String(bytes.length - 4)}`,
  );
  expect(snapshot.limitations).toContain(ANDROID_VBMETA_LIMITATIONS.unverified);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ descriptor_failure: null });
  expect(snapshot.limitations.join(" ")).toContain(
    "AVB footers on partition images other than boot images are out of scope",
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    kind: "android-vbmeta",
    algorithm_name: "SHA256_RSA2048",
    flag_names: ["HASHTREE_DISABLED", "VERIFICATION_DISABLED"],
    signatures_verified: false,
    public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
  });
  const chain = (
    root?.format_metadata?.kind === "android-vbmeta"
      ? root.format_metadata.descriptors
      : []
  ).find((descriptor) => descriptor.tag_name === "CHAIN_PARTITION");
  expect(chain).toMatchObject({
    public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
  });
  const publicKey = snapshot.occurrences.find(
    (row) => row.logical_path === "public_key",
  );
  expect(publicKey).toMatchObject({
    format_metadata: { kind: "android-vbmeta-entry", role: "public-key" },
    source_location: { length: SAMPLE_PUBLIC_KEY.length },
  });
  const node = snapshot.nodes.find(
    (row) => row.artifact_id === publicKey?.artifact_id,
  );
  expect(node?.sha256).toBe(sha256Hex(SAMPLE_PUBLIC_KEY));
  expect(node?.sha256).toBe(
    chain?.tag_name === "CHAIN_PARTITION" ? chain.public_key_sha256 : undefined,
  );

  const reader = new AndroidVbmetaArtifactReader(path);
  const stored = new Map<string, Buffer>();
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const metadata = reader.formatMetadata();
    if (!metadata) throw new Error("expected prepared vbmeta metadata");
    const expected = structuredClone(metadata);
    metadata.descriptors.pop();
    metadata.flag_names.pop();
    expect(reader.formatMetadata()).toEqual(expected);
    for (const entry of entries)
      stored.set(entry.path, await collect(await reader.open(entry)));
  } finally {
    await reader.close();
  }
  expect(stored.get("public_key")?.equals(SAMPLE_PUBLIC_KEY)).toBe(true);
  const descriptorFacts = root?.format_metadata;
  if (descriptorFacts?.kind !== "android-vbmeta")
    throw new Error("Expected vbmeta root metadata");
  for (const [index, descriptor] of descriptorFacts.descriptors.entries()) {
    const name = descriptor.tag_name.toLowerCase().replaceAll("_", "-");
    expect(stored.get(`descriptor-${String(index)}-${name}.bin`)).toEqual(
      bytes.subarray(
        descriptor.offset,
        descriptor.offset + 16 + descriptor.num_bytes_following,
      ),
    );
  }
  expect(
    stored.get("public_key_metadata")?.equals(SAMPLE_PUBLIC_KEY_METADATA),
  ).toBe(true);
  expect(
    createHash("sha256").update(stored.get("public_key")!).digest("hex"),
  ).toBe(node?.sha256);
  const carrier = await readFile(path);
  expect(carrier.equals(bytes)).toBe(true);
});

it.each([
  { name: "no tail", trailing: Buffer.alloc(0), status: "complete" },
  { name: "NUL padding", trailing: Buffer.alloc(3840), status: "complete" },
  {
    name: "nonzero data after a full padding chunk",
    trailing: Buffer.concat([Buffer.alloc(64 * 1024), Buffer.from([1])]),
    status: "unknown",
  },
])(
  "accounts for $name without losing stored facts",
  async ({ trailing, status }) => {
    const bytes = buildAndroidVbmeta({
      publicKey: SAMPLE_PUBLIC_KEY,
      trailing,
    });
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("padding.img", bytes),
    );
    expect(snapshot.coverage.status).toBe(status);
    const metadata = snapshot.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(metadata).toMatchObject({
      kind: "android-vbmeta",
      image_size: bytes.length - trailing.length,
      trailing_bytes: trailing.length,
      descriptor_failure: null,
      public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
    });
    const key = snapshot.occurrences.find(
      (row) => row.logical_path === "public_key",
    );
    expect(key).toMatchObject({
      source_location: { length: SAMPLE_PUBLIC_KEY.length },
    });
    expect(
      snapshot.nodes.find((node) => node.artifact_id === key?.artifact_id)
        ?.sha256,
    ).toBe(sha256Hex(SAMPLE_PUBLIC_KEY));
    if (status === "unknown")
      expect(snapshot.limitations.join(" ")).toContain(
        `1 byte(s) starting at offset ${String(bytes.length - 1)}`,
      );
  },
);

it.each([
  { name: "nonzero auxiliary gap", fill: 0x5a, status: "unknown" },
  { name: "verified NUL auxiliary gap", fill: 0, status: "complete" },
])(
  "accounts for a $name without losing stored facts",
  async ({ fill, status }) => {
    const gap = 4096;
    const auxiliarySize =
      Math.ceil(
        (SAMPLE_PUBLIC_KEY.length + SAMPLE_PUBLIC_KEY_METADATA.length + gap) /
          64,
      ) * 64;
    const built = buildAndroidVbmeta({
      publicKey: SAMPLE_PUBLIC_KEY,
      publicKeyMetadata: SAMPLE_PUBLIC_KEY_METADATA,
      header: {
        auxiliaryDataBlockSize: auxiliarySize,
        descriptorsOffset:
          SAMPLE_PUBLIC_KEY.length + SAMPLE_PUBLIC_KEY_METADATA.length + gap,
        descriptorsSize: 0,
      },
    });
    const bytes = Buffer.alloc(256 + auxiliarySize, fill);
    built.copy(bytes, 0);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("auxiliary-gap.img", bytes),
    );
    expect(snapshot.coverage.status).toBe(status);
    expect(
      snapshot.occurrences.find((row) => row.logical_path === "public_key"),
    ).toMatchObject({
      source_location: { length: SAMPLE_PUBLIC_KEY.length },
    });
    if (status === "unknown")
      expect(snapshot.limitations.join(" ")).toContain(
        `${String(auxiliarySize - SAMPLE_PUBLIC_KEY.length - SAMPLE_PUBLIC_KEY_METADATA.length)} byte(s) in 1 range(s), the first at file offset ${String(256 + SAMPLE_PUBLIC_KEY.length + SAMPLE_PUBLIC_KEY_METADATA.length)}, inside the vbmeta auxiliary block`,
      );
    else
      expect(snapshot.limitations).toEqual([
        "Android vbmeta inventory exposes the authentication block, public key, public key metadata, and decoded descriptors as stored children. AVB footers on partition images other than boot images are out of scope.",
        ANDROID_VBMETA_LIMITATIONS.untrusted,
        ANDROID_VBMETA_LIMITATIONS.unverified,
      ]);
  },
);

it("reports unknown coverage for overlapping auxiliary ranges", async () => {
  const bytes = buildAndroidVbmeta({
    publicKey: SAMPLE_PUBLIC_KEY,
    publicKeyMetadata: SAMPLE_PUBLIC_KEY_METADATA,
    header: { publicKeyMetadataOffset: 0 },
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("auxiliary-overlap.img", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations.join(" ")).toContain(
    "1 declared vbmeta auxiliary range(s), the first at file offset 256, overlap bytes already claimed by another declared auxiliary range.",
  );
  expect(snapshot.occurrences.map((row) => row.logical_path)).toContain(
    "public_key",
  );
});

it.each([
  {
    name: "nonzero authentication gap and tail",
    fill: 0x5a,
    status: "unknown",
  },
  {
    name: "verified NUL authentication gap and tail",
    fill: 0,
    status: "complete",
  },
])(
  "accounts for a $name without losing stored facts",
  async ({ fill, status }) => {
    const auth = Buffer.alloc(128, fill);
    auth.fill(0x11, 0, 32);
    auth.fill(0x22, 48, 64);
    const built = buildAndroidVbmeta({
      publicKey: SAMPLE_PUBLIC_KEY,
      header: {
        authenticationDataBlockSize: 128,
        hashOffset: 0,
        hashSize: 32,
        signatureOffset: 48,
        signatureSize: 16,
      },
    });
    const bytes = Buffer.concat([
      built.subarray(0, 256),
      auth,
      built.subarray(256),
    ]);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("authentication-gap.img", bytes),
    );
    expect(snapshot.coverage.status).toBe(status);
    expect(
      snapshot.occurrences.find(
        (row) => row.logical_path === "authentication_block",
      ),
    ).toMatchObject({ source_location: { length: 128 } });
    if (status === "unknown")
      expect(snapshot.limitations.join(" ")).toContain(
        "80 byte(s) in 2 range(s), the first at file offset 288, inside the vbmeta authentication block",
      );
    else
      expect(snapshot.limitations).toEqual([
        "Android vbmeta inventory exposes the authentication block, public key, public key metadata, and decoded descriptors as stored children. AVB footers on partition images other than boot images are out of scope.",
        ANDROID_VBMETA_LIMITATIONS.untrusted,
        ANDROID_VBMETA_LIMITATIONS.unverified,
      ]);
  },
);

it("reports unknown coverage for overlapping authentication ranges", async () => {
  const bytes = buildAndroidVbmeta({
    hash: Buffer.alloc(32, 0x11),
    signature: Buffer.alloc(32, 0x22),
    header: {
      authenticationDataBlockSize: 64,
      hashOffset: 0,
      hashSize: 32,
      signatureOffset: 16,
      signatureSize: 32,
    },
  });
  bytes.fill(0xab, 256, 256 + 48);
  bytes.fill(0, 256 + 48, 256 + 64);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("authentication-overlap.img", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual([
    "Android vbmeta inventory exposes the authentication block, public key, public key metadata, and decoded descriptors as stored children. AVB footers on partition images other than boot images are out of scope.",
    "1 declared vbmeta authentication range(s), the first at file offset 272, overlap bytes already claimed by another declared authentication range.",
    ANDROID_VBMETA_LIMITATIONS.untrusted,
    ANDROID_VBMETA_LIMITATIONS.unverified,
  ]);
});

it("reports complete coverage for a zero-padded authentication block with a zero-size signature", async () => {
  const bytes = buildAndroidVbmeta({
    hash: Buffer.alloc(32, 0x11),
    header: { signatureOffset: 16, signatureSize: 0 },
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("authentication-zero-sig.img", bytes),
  );
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations).toEqual([
    "Android vbmeta inventory exposes the authentication block, public key, public key metadata, and decoded descriptors as stored children. AVB footers on partition images other than boot images are out of scope.",
    ANDROID_VBMETA_LIMITATIONS.untrusted,
    ANDROID_VBMETA_LIMITATIONS.unverified,
  ]);
});

it.each([0, 1])(
  "bounds optional padding reads at the selected allowance plus %i",
  async (extra) => {
    const allowance = 64 * 1024 + 1;
    const trailing = Buffer.alloc(allowance + extra);
    const bytes = buildAndroidVbmeta({ trailing });
    const imageSize = bytes.length - trailing.length;
    const path = await writeCarrier("bounded-padding.img", bytes);
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new AndroidVbmetaArtifactReader(path, admitted, {
      ...DEFAULT_ANDROID_VBMETA_READER_LIMITS,
      auxiliary_block_bytes: allowance,
    });
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    const tailReads: { offset: number; length: number }[] = [];
    const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (typeof args[3] === "number" && args[3] >= imageSize)
        tailReads.push({ offset: args[3], length: Number(args[2]) });
      return Reflect.apply(nativeRead, admitted.handle, args);
    }) as typeof admitted.handle.read);
    let coverage:
      | { status: string; limitations: readonly string[] }
      | undefined;
    try {
      for await (const _entry of reader.entries(undefined, {
        onCoverage: (value) => {
          coverage = value;
        },
      }))
        throw new Error("Empty vbmeta must not publish entries");
      expect(coverage?.status).toBe(extra === 0 ? "complete" : "unknown");
      expect(tailReads.reduce((sum, read) => sum + read.length, 0)).toBe(
        allowance,
      );
      expect(tailReads.every((read) => read.length <= 64 * 1024)).toBe(true);
      if (extra === 0)
        expect(coverage?.limitations).toEqual(
          Object.values(ANDROID_VBMETA_LIMITATIONS),
        );
      if (extra > 0)
        expect(coverage?.limitations.join(" ")).toContain(
          `1 byte(s) starting at offset ${String(imageSize + allowance)}`,
        );
    } finally {
      reads.mockRestore();
      await reader.close();
      await admitted.handle.close();
    }
  },
);

it("refuses descriptors past the selected count and admits them once raised", async () => {
  const path = await writeCarrier(
    "many-descriptors.img",
    androidVbmetaDescriptorCountOverflow(),
  );
  const refused = new AndroidVbmetaArtifactReader(path);
  try {
    await expect(listEntries(refused)).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.android_vbmeta.descriptor_count",
        effective_value: DEFAULT_ANDROID_VBMETA_READER_LIMITS.descriptor_count,
        unit: "count",
        required_value: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
        can_increase: true,
        update_mode: "parameter",
      },
    });
  } finally {
    await refused.close();
  }
  const admitted = new AndroidVbmetaArtifactReader(path, undefined, {
    ...DEFAULT_ANDROID_VBMETA_READER_LIMITS,
    descriptor_count: ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
  });
  try {
    await listEntries(admitted);
    expect(admitted.formatMetadata()?.descriptor_failure).toBeNull();
    expect(admitted.formatMetadata()?.descriptors).toHaveLength(
      ANDROID_VBMETA_OVERFLOW_DESCRIPTORS,
    );
  } finally {
    await admitted.close();
  }
});

it("keeps parser refusal kinds on the reader", async () => {
  for (const fixture of androidVbmetaRefusals()) {
    const path = await writeCarrier(`${fixture.name}.img`, fixture.bytes);
    await expect(
      scanCanonicalArtifactInventory(path),
      fixture.name,
    ).rejects.toMatchObject(
      fixture.kind === "limit"
        ? { reason: "limit", boundary: "capacity" }
        : { reason: fixture.kind },
    );
  }
});

it("keeps decoded descriptors before a malformed one and names it", async () => {
  const path = await writeCarrier(
    "malformed-later.img",
    androidVbmetaMalformedLaterDescriptor(),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("android-vbmeta");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.occurrences.map(({ logical_path }) => logical_path)).toEqual([
    ".",
    "descriptor-0-property.bin",
    "descriptor-1-hashtree.bin",
  ]);
  expect(snapshot.limitations.join(" ")).toContain(
    "Descriptor walk stopped at file offset",
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  const metadata =
    root?.format_metadata?.kind === "android-vbmeta"
      ? root.format_metadata
      : undefined;
  expect(metadata?.descriptors.map(({ tag_name }) => tag_name)).toEqual([
    "PROPERTY",
    "HASHTREE",
  ]);
  expect(metadata?.descriptor_failure).toMatchObject({
    kind: "malformed",
    field: "hash algorithm",
  });
  const reader = new AndroidVbmetaArtifactReader(path);
  try {
    for await (const entry of reader.entries()) {
      expect(entry.path).toMatch(
        /^descriptor-[01]-(?:property|hashtree)\.bin$/u,
      );
      expect(entry.formatMetadata).toMatchObject({
        kind: "android-vbmeta-descriptor",
      });
      expect(await collect(await reader.open(entry))).toEqual(
        (await readFile(path)).subarray(
          entry.byteOffset!,
          entry.byteOffset! + entry.declaredSize!,
        ),
      );
    }
  } finally {
    await reader.close();
  }
});

it("rejects descriptor reads after the prepared carrier changes", async () => {
  const bytes = sampleAndroidVbmeta();
  const path = await writeCarrier("changed.img", bytes);
  const reader = new AndroidVbmetaArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const descriptor = entries.find(
      (entry) => entry.formatMetadata?.kind === "android-vbmeta-descriptor",
    );
    expect(descriptor).toBeDefined();
    await writeFile(path, Buffer.concat([bytes, Buffer.from([0])]));
    await expect(reader.open(descriptor!)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
});

it("publishes no descriptors after cancellation during header admission and can retry", async () => {
  const path = await writeCarrier("cancelled.img", sampleAndroidVbmeta());
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidVbmetaArtifactReader(path, admitted);
  const controller = new AbortController();
  const reason = new Error("cancel vbmeta header");
  const nativeRead = admitted.handle.read.bind(admitted.handle);
  const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
    ...args: unknown[]
  ) => {
    const result = await Reflect.apply(nativeRead, admitted.handle, args);
    if (args[3] === 0) controller.abort(reason);
    return result;
  }) as typeof admitted.handle.read);
  const onCoverage = vi.fn();
  try {
    await expect(
      (async () => {
        for await (const _entry of reader.entries(controller.signal, {
          onCoverage,
        })) {
          throw new Error("Cancelled admission published an entry");
        }
      })(),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    expect(onCoverage).not.toHaveBeenCalled();
    expect(reader.formatMetadata()).toBeUndefined();
    reads.mockRestore();
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(
      entries.filter(
        (entry) => entry.formatMetadata?.kind === "android-vbmeta-descriptor",
      ),
    ).toHaveLength(6);
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

artifactReaderLifecycleCases({
  image: sampleAndroidVbmeta,
  createReader: (path, admitted) =>
    new AndroidVbmetaArtifactReader(path, admitted),
});

it("keeps the header and stored ranges when the first descriptor stops the walk", async () => {
  const bytes = sampleAndroidVbmeta().subarray(0, -4);
  const first =
    256 + Number(bytes.readBigUInt64BE(12)) + Number(bytes.readBigUInt64BE(96));
  bytes.writeBigUInt64BE(1n << 63n, first + 16);
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("malformed-first.img", bytes),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(
    snapshot.occurrences.map(({ logical_path }) => logical_path).sort(),
  ).toEqual([".", "authentication_block", "public_key", "public_key_metadata"]);
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    kind: "android-vbmeta",
    public_key_sha256: sha256Hex(SAMPLE_PUBLIC_KEY),
    descriptors: [],
    descriptor_failure: { descriptor_offset: first, offset: first + 16 },
  });
});
