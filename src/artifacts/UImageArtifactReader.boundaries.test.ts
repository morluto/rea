import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  artifactPreparationRecoveryCases,
  artifactReaderLifecycleCases,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import { writeFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { UImageArtifactReader } from "./UImageArtifactReader.js";
import { buildUImage, buildMultiPayload } from "../../tests/fixtures/uimage.js";
import {
  parseUImageHeaderFields,
  parseMultiImageTable,
  UIMAGE_HEADER_SIZE,
  UIMAGE_MULTI_TABLE_WINDOW,
} from "../domain/uimageFormat.js";

const fixture = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-uimage-boundary-", "image", bytes);

it.each([
  [13, "nios", 13, "lynxos"],
  [14, "microblaze", 14, "vxworks"],
  [21, "openrisc", 16, "qnx"],
  [22, "arm64", 17, "u-boot"],
  [26, "riscv", 29, "elf"],
] as const)(
  "retains official architecture %s and OS identifiers",
  (arch, archName, os, osName) => {
    const result = parseUImageHeaderFields(buildUImage({ arch, os }));
    expect(result).toMatchObject({
      ok: true,
      value: { arch, archName, os, osName },
    });
  },
);

it("retains raw name bytes when mkimage's fixed field truncates UTF-8", () => {
  const bytes = buildUImage({ name: "测".repeat(11) });
  const result = parseUImageHeaderFields(bytes);
  expect(result).toMatchObject({
    ok: true,
    value: { name: null, nameBytesHex: bytes.subarray(32, 64).toString("hex") },
  });
});

it("aligns large component extents without signed 32-bit coercion or allocation", () => {
  const table = Buffer.alloc(12);
  table.writeUInt32BE(0x8000_0001, 0);
  table.writeUInt32BE(1, 4);
  expect(parseMultiImageTable(table, 12 + 0x8000_0004 + 1)).toEqual({
    ok: true,
    value: [
      { index: 0, byteOffset: 76, declaredSize: 0x8000_0001 },
      { index: 1, byteOffset: 76 + 0x8000_0004, declaredSize: 1 },
    ],
  });
});

it("preserves cancellation during payload CRC admission", async () => {
  const path = await fixture(
    buildUImage({ payload: Buffer.alloc(128 * 1024, 0x61) }),
  );
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new UImageArtifactReader(path, admitted);
  const controller = new AbortController(),
    reason = new Error("cancel CRC verification");
  const nativeRead = admitted.handle.read.bind(admitted.handle);
  const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
    ...args: unknown[]
  ) => {
    const result = await Reflect.apply(nativeRead, admitted.handle, args);
    if (args[3] === 64) controller.abort(reason);
    return result;
  }) as typeof admitted.handle.read);
  try {
    await expect(
      (async () => {
        for await (const _entry of reader.entries(controller.signal)) {
          /* Exhaust the admitted operation. */
        }
      })(),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
    reads.mockRestore();
    const recovered = await collectEntries(reader);
    expect(recovered).toHaveLength(1);
    expect(
      (await buffer(await reader.open(recovered[0]!))).equals(
        Buffer.alloc(128 * 1024, 0x61),
      ),
    ).toBe(true);
  } finally {
    try {
      await reader.close();
    } finally {
      reads.mockRestore();
      await admitted.handle.close();
    }
  }
});

it("admits a multi-image count before scanning the remaining payload", async () => {
  const payload = Buffer.concat([
    buildMultiPayload(Array.from({ length: 4097 }, () => Buffer.from("x"))),
    Buffer.alloc(1024 * 1024),
  ]);
  const path = await fixture(buildUImage({ type: 4, payload }));
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new UImageArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
    });
    expect(reads.mock.calls.length).toBeGreaterThan(0);
    for (const call of reads.mock.calls) {
      const [, , length, position] = call as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      expect(Number.isSafeInteger(position)).toBe(true);
      expect(Number.isSafeInteger(length)).toBe(true);
      expect(position).toBeGreaterThanOrEqual(0);
      expect(length).toBeGreaterThanOrEqual(0);
      if (length > 0)
        expect(position + length).toBeLessThanOrEqual(
          UIMAGE_HEADER_SIZE + UIMAGE_MULTI_TABLE_WINDOW,
        );
    }
    const results = await Promise.all(
      reads.mock.results.map(
        ({ value }) => value as Promise<{ bytesRead: number }>,
      ),
    );
    expect(
      results.reduce((sum, result) => sum + result.bytesRead, 0),
    ).toBeLessThanOrEqual(UIMAGE_HEADER_SIZE + UIMAGE_MULTI_TABLE_WINDOW);
  } finally {
    try {
      await reader.close();
    } finally {
      reads.mockRestore();
      await admitted.handle.close();
    }
  }
});

it("rejects a source changed after its header and CRC were prepared", async () => {
  const bytes = buildUImage();
  const path = await fixture(bytes),
    reader = new UImageArtifactReader(path);
  try {
    const [entry] = await collectEntries(reader);
    await writeFile(path, Buffer.concat([bytes, Buffer.from([0])]));
    await expect(reader.open(entry!)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
});

it("verifies CRC through short positional reads into reused storage", async () => {
  const payload = Buffer.alloc(640 * 1024 + 3, 0x61);
  payload.set([0x62, 0x63, 0x64], payload.length - 3);
  const path = await fixture(buildUImage({ payload }));
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new UImageArtifactReader(path, admitted);
  const nativeRead = admitted.handle.read.bind(admitted.handle);
  const storage = new Set<ArrayBufferLike>();
  const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
    bytes: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => {
    if (position >= UIMAGE_HEADER_SIZE) storage.add(bytes.buffer);
    return nativeRead(
      bytes,
      offset,
      position === UIMAGE_HEADER_SIZE ? Math.min(length, 17) : length,
      position,
    );
  }) as typeof admitted.handle.read);
  try {
    expect(await collectEntries(reader)).toHaveLength(1);
    expect(reader.formatMetadata()?.crc_verified).toBe(true);
    expect(storage.size).toBe(1);
    expect(reads.mock.calls.length).toBeGreaterThan(3);
  } finally {
    reads.mockRestore();
    try {
      await reader.close();
    } finally {
      await admitted.handle.close();
    }
  }
});

it("checks a multi-chunk stored payload incrementally and preserves read cancellation", async () => {
  const bytes = buildUImage({ payload: Buffer.alloc(2 * 1024 * 1024, 0x61) });
  const path = await fixture(bytes);
  const reader = new UImageArtifactReader(path);
  try {
    const [entry] = await collectEntries(reader);
    const controller = new AbortController(),
      reason = new Error("cancel member bytes");
    const stream = await reader.open(entry!, controller.signal);
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort(reason);
    await expect(iterator.next()).rejects.toMatchObject({
      reason: "cancelled",
      cause: reason,
    });
    expect(
      (await buffer(await reader.open(entry!))).equals(bytes.subarray(64)),
    ).toBe(true);
  } finally {
    await reader.close();
  }
});

artifactReaderLifecycleCases({
  image: () =>
    buildUImage({
      type: 4,
      payload: buildMultiPayload([Buffer.from("a"), Buffer.from("b")]),
    }),
  createReader: (path, admitted) => new UImageArtifactReader(path, admitted),
});

it("reports impossible over-cap component extents as malformed", async () => {
  const payload = Buffer.alloc(UIMAGE_MULTI_TABLE_WINDOW);
  for (let offset = 0; offset < payload.length; offset += 4)
    payload.writeUInt32BE(1, offset);
  const reader = new UImageArtifactReader(
    await fixture(buildUImage({ type: 4, payload })),
  );
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "malformed",
    });
  } finally {
    await reader.close();
  }
});

it("reports a uImage header cut short after its magic as truncated", async () => {
  const reader = new UImageArtifactReader(
    await fixture(buildUImage().subarray(0, 12)),
  );
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "uimage",
        offset: 0,
        field: "header",
        extent: { availableBytes: 12, requiredBytes: UIMAGE_HEADER_SIZE },
      },
    });
  } finally {
    await reader.close();
  }
});

artifactPreparationRecoveryCases({
  image: () => buildUImage({ payload: Buffer.from("payload") }),
  createReader: (path, admitted) => new UImageArtifactReader(path, admitted),
});
