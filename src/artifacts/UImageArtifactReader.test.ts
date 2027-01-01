import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { UImageArtifactReader } from "./UImageArtifactReader.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { buildMultiPayload, buildUImage } from "../../tests/fixtures/uimage.js";
import {
  parseMultiImageTable,
  parseUImageHeaderFields,
  UIMAGE_HEADER_SIZE,
  UIMAGE_MAGIC,
} from "../domain/uimageFormat.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-uimage-", name, bytes);

it("parses header facts with raw and named fields", () => {
  const bytes = buildUImage({
    arch: 2,
    os: 5,
    type: 2,
    compression: 0,
    loadAddress: 0x8000,
    entryPoint: 0x8000,
    timestamp: 1700000000,
    name: "test-kernel",
    payload: Buffer.from("kernel-bytes"),
  });
  const parsed = parseUImageHeaderFields(bytes.subarray(0, UIMAGE_HEADER_SIZE));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value).toMatchObject({
    magic: UIMAGE_MAGIC,
    arch: 2,
    archName: "arm",
    os: 5,
    osName: "linux",
    type: 2,
    typeName: "kernel",
    compression: 0,
    compressionName: "none",
    loadAddress: 0x8000,
    entryPoint: 0x8000,
    timestamp: 1700000000,
    timestampIso: "2023-11-14T22:13:20.000Z",
    payloadSize: "kernel-bytes".length,
    name: "test-kernel",
  });
});

it("names unknown enum values as unknown instead of failing", () => {
  const bytes = buildUImage({
    arch: 250,
    os: 250,
    type: 250,
    compression: 250,
  });
  const parsed = parseUImageHeaderFields(bytes.subarray(0, UIMAGE_HEADER_SIZE));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value).toMatchObject({
    archName: "unknown",
    osName: "unknown",
    typeName: "unknown",
    compressionName: "unknown",
  });
});

it("marks coverage unknown when header identifiers are outside the documented tables", async () => {
  const path = await writeCarrier(
    "uimage-unknown-identifiers",
    buildUImage({
      arch: 250,
      os: 250,
      type: 250,
      compression: 250,
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("uimage");
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual(
    expect.arrayContaining([
      "OS identifier 250 is outside the documented table, so the OS is unknown.",
      "Architecture identifier 250 is outside the documented table, so the architecture is unknown.",
      "Image type identifier 250 is outside the documented table, so the image type is unknown.",
      "Compression identifier 250 is outside the documented table, so the compression is unknown.",
    ]),
  );
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "uimage",
    arch: 250,
    arch_name: "unknown",
    os: 250,
    os_name: "unknown",
    type: 250,
    type_name: "unknown",
    compression: 250,
    compression_name: "unknown",
  });
});

it.each([
  [14, "kernel_noload"],
  [22, "loadable"],
  [45, "tfa-bl31"],
  [47, "amlimage"],
  [48, "unknown"],
])("names image type %i as %s", (type, typeName) => {
  const bytes = buildUImage({ type });
  const parsed = parseUImageHeaderFields(bytes.subarray(0, UIMAGE_HEADER_SIZE));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value).toMatchObject({ type, typeName });
});

it("rejects a bad magic and a bad header CRC", () => {
  const good = buildUImage();
  const badMagic = Buffer.from(good);
  badMagic.writeUInt32BE(0xdeadbeef, 0);
  expect(
    parseUImageHeaderFields(badMagic.subarray(0, UIMAGE_HEADER_SIZE)).ok,
  ).toBe(false);
  const badCrc = buildUImage({ corruptHeaderCrc: true });
  const parsed = parseUImageHeaderFields(
    badCrc.subarray(0, UIMAGE_HEADER_SIZE),
  );
  expect(parsed.ok).toBe(false);
  if (!parsed.ok)
    expect(parsed.error.message).toContain("header CRC32 mismatch");
});

it("reports a short uImage header as truncated with its extent", () => {
  const parsed = parseUImageHeaderFields(buildUImage().subarray(0, 12));
  expect(parsed).toMatchObject({
    ok: false,
    error: {
      _tag: "UImageTruncatedFailure",
      availableBytes: 12,
      requiredBytes: UIMAGE_HEADER_SIZE,
      message: "uImage header is truncated: 12 bytes, expected 64",
    },
  });
});

it("splits a multi-image size table and rejects malformed tables", () => {
  const parts = [Buffer.from("aaa"), Buffer.from("bbbbb")];
  const payload = buildMultiPayload(parts);
  const parsed = parseMultiImageTable(payload, payload.length);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value).toEqual([
    {
      index: 0,
      byteOffset: UIMAGE_HEADER_SIZE + 12,
      declaredSize: 3,
    },
    {
      index: 1,
      byteOffset: UIMAGE_HEADER_SIZE + 16,
      declaredSize: 5,
    },
  ]);
  const noTerminator = Buffer.from([0, 0, 0, 3, 0x61, 0x62, 0x63]);
  expect(parseMultiImageTable(noTerminator, noTerminator.length).ok).toBe(
    false,
  );
  const overrun = Buffer.concat([
    Buffer.from([0, 0, 0, 99, 0, 0, 0, 0]),
    Buffer.from("short"),
  ]);
  expect(parseMultiImageTable(overrun, overrun.length).ok).toBe(false);
});

it("classifies uImage bytes as a container by content, not by suffix", () => {
  const bytes = buildUImage();
  expect(classifyArtifactBytesAtPath("firmware.bin", bytes)).toEqual({
    kind: "container",
    format: "uimage",
  });
  expect(
    classifyArtifactBytesAtPath("firmware.bin", Buffer.from("nope")),
  ).toEqual({
    kind: "resource",
    format: "file",
  });
});

it("inventories a kernel image with its stored payload", async () => {
  const payload = Buffer.from("kernel-bytes");
  const path = await writeCarrier(
    "uimage-kernel",
    buildUImage({
      arch: 22,
      os: 5,
      type: 2,
      compression: 0,
      loadAddress: 0x40080000,
      entryPoint: 0x40080000,
      name: "arm64-kernel",
      payload,
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("uimage");
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).toContain("not decompressed");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root).toMatchObject({ artifact_kind: "container" });
  expect(root?.format_metadata).toMatchObject({
    kind: "uimage",
    magic: UIMAGE_MAGIC,
    arch: 22,
    arch_name: "arm64",
    os_name: "linux",
    type_name: "kernel",
    compression_name: "none",
    load_address: 0x40080000,
    entry_point: 0x40080000,
    name: "arm64-kernel",
    crc_verified: true,
    sub_image_count: 0,
  });
  const entry = snapshot.occurrences.find(
    (row) => row.logical_path === "payload.bin",
  );
  expect(entry).toMatchObject({
    declared_size: payload.length,
    artifact_format: "file",
  });
  const reader = closedAfterTest(new UImageArtifactReader(path));
  const entries = await collectEntries(reader);
  expect(entries).toHaveLength(1);
  expect((await buffer(await reader.open(entries[0]!))).equals(payload)).toBe(
    true,
  );
});

it("keeps coverage unknown when bytes follow the declared payload", async () => {
  const payload = Buffer.from("kernel-bytes");
  const image = buildUImage({ type: 2, payload });
  const appended = Buffer.from("appended-rootfs");
  const path = await writeCarrier(
    "uimage-appended",
    Buffer.concat([image, appended]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("uimage");
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.declared_size]),
  ).toEqual([["payload.bin", payload.length]]);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    `${String(appended.length)} byte(s) after the uImage payload, starting at offset ${String(image.length)}, were not exposed as entries.`,
  );
});

it("splits multi images and keeps compressed payloads as stored", async () => {
  const partA = Buffer.from("first-part");
  const partB = Buffer.from("second-part-longer");
  const multi = await writeCarrier(
    "uimage-multi",
    buildUImage({
      type: 4,
      name: "multi-test",
      payload: buildMultiPayload([partA, partB]),
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(multi);
  expect(snapshot.manifest.root_format).toBe("uimage");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    type_name: "multi",
    name: "multi-test",
    sub_image_count: 2,
  });
  expect(snapshot.limitations.join(" ")).toContain("size table");
  const reader = new UImageArtifactReader(multi);
  try {
    const entries = await collectEntries(reader);
    expect(entries.map((item) => item.path).sort()).toEqual([
      "image-0.bin",
      "image-1.bin",
      "payload.bin",
    ]);
    const byPath = new Map(entries.map((item) => [item.path, item]));
    expect(
      (await buffer(await reader.open(byPath.get("image-0.bin")!))).equals(
        partA,
      ),
    ).toBe(true);
    expect(
      (await buffer(await reader.open(byPath.get("image-1.bin")!))).equals(
        partB,
      ),
    ).toBe(true);
    expect(
      (await buffer(await reader.open(byPath.get("payload.bin")!))).equals(
        buildMultiPayload([partA, partB]),
      ),
    ).toBe(true);
  } finally {
    await reader.close();
  }

  const gzipPayload = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3]);
  const gzip = await writeCarrier(
    "uimage-gzip",
    buildUImage({ type: 2, compression: 1, payload: gzipPayload }),
  );
  const gzipSnapshot = await scanCanonicalArtifactInventory(gzip);
  expect(
    gzipSnapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ compression_name: "gzip" });
  const gzipReader = closedAfterTest(new UImageArtifactReader(gzip));
  const entries = await collectEntries(gzipReader);
  expect(
    (await buffer(await gzipReader.open(entries[0]!))).equals(gzipPayload),
  ).toBe(true);
});

it("splits a script image's size table like a multi image", async () => {
  const script = Buffer.from("setenv bootargs console=ttyS0\nbootz\n");
  const payload = buildMultiPayload([script]);
  const path = await writeCarrier(
    "uimage-script",
    buildUImage({ type: 6, name: "boot script", payload }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    type_name: "script",
    sub_image_count: 1,
  });
  expect(snapshot.limitations.join(" ")).toContain("size table");
  const reader = closedAfterTest(new UImageArtifactReader(path));
  const entries = await collectEntries(reader);
  const byPath = new Map(entries.map((item) => [item.path, item]));
  expect([...byPath.keys()].sort()).toEqual(["image-0.bin", "payload.bin"]);
  expect(
    (await buffer(await reader.open(byPath.get("image-0.bin")!))).equals(
      script,
    ),
  ).toBe(true);
  expect(
    (await buffer(await reader.open(byPath.get("payload.bin")!))).equals(
      payload,
    ),
  ).toBe(true);
});

it("fails closed on corrupt header CRC, truncation, and default-policy data CRC mismatch", async () => {
  const formatCases: [string, Buffer, RegExp][] = [
    [
      "header CRC",
      buildUImage({ corruptHeaderCrc: true }),
      /header CRC32 mismatch/u,
    ],
    [
      "truncated payload",
      buildUImage({ payload: Buffer.from("twelve-bytes") }).subarray(0, 70),
      /^uImage is truncated:/u,
    ],
  ];
  for (const [label, bytes, pattern] of formatCases) {
    const path = await writeCarrier(
      `uimage-bad-${label.replaceAll(" ", "-")}`,
      bytes,
    );
    await expect(scanCanonicalArtifactInventory(path)).rejects.toThrow(pattern);
  }

  const badDataCrcPath = await writeCarrier(
    "uimage-bad-data-crc",
    buildUImage({ corruptDataCrc: true }),
  );
  await expect(
    scanCanonicalArtifactInventory(badDataCrcPath),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "declared-digest",
    details: {
      logicalPath: ".",
      algorithm: "crc32",
    },
  });

  const continued = await scanCanonicalArtifactInventory(badDataCrcPath, {
    integrity: "record-and-continue",
  });
  expect(continued.manifest.root_format).toBe("uimage");
  expect(
    continued.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ kind: "uimage", crc_verified: false });
  expect(
    continued.occurrences.find((row) => row.logical_path === "payload.bin"),
  ).toBeDefined();
  expect(continued.integrity_contradictions).toEqual([
    expect.objectContaining({
      logical_path: ".",
      algorithm: "crc32",
    }),
  ]);
});

it("fails closed under default policy and retains payload.bin under record-and-continue on malformed multi/script size tables", async () => {
  const cases: [string, Buffer][] = [
    [
      "multi-table-without-terminator",
      buildUImage({
        type: 4,
        payload: Buffer.from([0, 0, 0, 3, 0x61, 0x62, 0x63]),
      }),
    ],
    [
      "script-without-size-table",
      buildUImage({ type: 6, payload: Buffer.from("echo hi\n") }),
    ],
  ];
  for (const [label, bytes] of cases) {
    const path = await writeCarrier(`uimage-${label}`, bytes);
    await expect(scanCanonicalArtifactInventory(path)).rejects.toThrow(
      /no zero terminator/u,
    );
    const snapshot = await scanCanonicalArtifactInventory(path, {
      integrity: "record-and-continue",
    });
    expect(snapshot.manifest.root_format).toBe("uimage");
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations.join(" ")).toContain("no zero terminator");
    expect(
      snapshot.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "uimage", sub_image_count: 0, crc_verified: true });
    expect(
      snapshot.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => row.logical_path),
    ).toEqual(["payload.bin"]);
  }
});

it("rejects an entry that does not match its owning inventory", async () => {
  const path = await writeCarrier("uimage-mismatch", buildUImage());
  const reader = closedAfterTest(new UImageArtifactReader(path));
  const entries = [];
  for await (const item of reader.entries()) entries.push(item);
  const forged = { ...entries[0]!, declaredSize: 999 };
  await expect(reader.open(forged)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "entry-metadata",
  });
  const foreign = { ...entries[0]!, adapterKey: "foreign" };
  await expect(reader.open(foreign)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "foreign-entry",
  });
});

it("reports a uImage cut before the last signature byte as a truncated header", async () => {
  const bytes = buildUImage().subarray(0, 3);
  expect(classifyArtifactBytesAtPath("firmware.bin", bytes)).toEqual({
    kind: "container",
    format: "uimage",
  });
  const path = await writeCarrier("uimage-cut-signature", bytes);
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "uimage" },
  });
  const reader = closedAfterTest(new UImageArtifactReader(path));
  await expect(collectEntries(reader)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "uimage",
      detail: "uImage header is truncated: 3 bytes, expected 64",
      offset: 0,
      field: "header",
      extent: { availableBytes: 3, requiredBytes: UIMAGE_HEADER_SIZE },
    },
  });
});

it("keeps shorter and different uImage signature prefixes unrecognized", () => {
  const image = buildUImage();
  const otherLastByte = Buffer.from(image.subarray(0, 8));
  otherLastByte[3] = 0x57;
  for (const bytes of [image.subarray(0, 2), otherLastByte])
    expect(classifyArtifactBytesAtPath("firmware.bin", bytes).format).toBe(
      "file",
    );
});

it.each([1, 2, 3])(
  "keeps a %i-byte uImage signature prefix of a longer file unrecognized",
  (length) => {
    expect(
      recognizeArtifactFormat({
        prefix: buildUImage().subarray(0, length),
        fileSize: UIMAGE_HEADER_SIZE,
        espFlashLayout: false,
      })?.format,
    ).not.toBe("uimage");
  },
);
