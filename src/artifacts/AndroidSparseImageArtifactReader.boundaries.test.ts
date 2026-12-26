import { artifactPreparationRecoveryCases } from "../../tests/fixtures/artifactReaderLifecycle.js";
import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import { AndroidSparseImageArtifactReader } from "./AndroidSparseImageArtifactReader.js";
import {
  ANDROID_SPARSE_CHUNK_HEADER_BYTES,
  ANDROID_SPARSE_FILE_HEADER_BYTES,
  ANDROID_SPARSE_LISTED_CHUNKS,
} from "../domain/firmware/androidSparseImage.js";
import {
  buildAndroidSparseImage,
  expandAndroidSparseChunks,
  mixedAndroidSparseChunks,
  mixedAndroidSparseImage,
  oneBlockFillAndroidSparseImage,
  type AndroidSparseChunkSpec,
} from "../domain/firmware/androidSparseImage.fixture.js";

const fixture = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-android-sparse-boundary-", "system.img", bytes);

const entries = async (reader: AndroidSparseImageArtifactReader) => {
  const result = [];
  for await (const entry of reader.entries()) result.push(entry);
  return result;
};

it("reads only chunk headers once RAW payloads move past the window", async () => {
  const blockSize = 64 * 1024;
  const chunks = Array.from({ length: 16 }, () => ({
    type: "raw" as const,
    data: Buffer.alloc(blockSize),
  }));
  const path = await fixture(buildAndroidSparseImage({ blockSize, chunks }));
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    expect(await entries(reader)).toHaveLength(1);
    const ranges = reads.mock.calls.map((call) => {
      const [, , length, position] = call as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      return { position, length };
    });
    const chunkStride = ANDROID_SPARSE_CHUNK_HEADER_BYTES + blockSize;
    expect(ranges.slice(2)).toEqual(
      Array.from({ length: chunks.length - 1 }, (_, index) => ({
        position: ANDROID_SPARSE_FILE_HEADER_BYTES + (index + 1) * chunkStride,
        length: ANDROID_SPARSE_CHUNK_HEADER_BYTES + 4,
      })),
    );
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

const readRanges = (reads: { mock: { calls: unknown[][] } }) =>
  reads.mock.calls.map((call) => {
    const [, , length, position] = call as [
      Buffer,
      number,
      number,
      number | bigint,
    ];
    return { position: Number(position), length };
  });

const payloadOffset = (
  chunks: readonly AndroidSparseChunkSpec[],
  index: number,
): number =>
  chunks
    .slice(0, index)
    .reduce(
      (offset, chunk) =>
        offset +
        ANDROID_SPARSE_CHUNK_HEADER_BYTES +
        (chunk.type === "raw"
          ? (chunk.data?.length ?? 0)
          : chunk.type === "dont-care"
            ? 0
            : 4),
      ANDROID_SPARSE_FILE_HEADER_BYTES,
    ) + ANDROID_SPARSE_CHUNK_HEADER_BYTES;

const WINDOW_BYTES = 64 * 1024;

it("walks many small RAW chunks through a bounded number of window reads", async () => {
  const chunks = Array.from({ length: 20_000 }, (_, index) => ({
    type: "raw" as const,
    data: Buffer.alloc(8, index),
  }));
  const image = buildAndroidSparseImage({ blockSize: 4, chunks });
  const path = await fixture(image);
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    expect(await entries(reader)).toHaveLength(1);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(
      Math.ceil(image.length / (WINDOW_BYTES - 32)) + 1,
    );
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

it("expands many tiny RAW runs through bounded reads and streams a large run directly", async () => {
  const blockSize = 4;
  const largeRaw = Buffer.alloc(4 * WINDOW_BYTES);
  for (let index = 0; index < largeRaw.length; index += 1)
    largeRaw[index] = (index * 7) & 0xff;
  const tiny = (count: number, seed: number): AndroidSparseChunkSpec[] =>
    Array.from({ length: count }, (_, index): AndroidSparseChunkSpec => {
      if (index % 11 === 10) return { type: "dont-care", blocks: 2 };
      if (index % 7 === 6)
        return {
          type: "fill",
          blocks: 3,
          pattern: Buffer.from([seed, index & 0xff, 0x5a, 0xa5]),
        };
      if (index % 97 === 96) return { type: "crc32", value: index };
      const data = Buffer.alloc(4 * (1 + (index % 10)));
      data.writeUInt32LE((seed << 24) | index, 0);
      return { type: "raw", data };
    });
  const chunks: AndroidSparseChunkSpec[] = [
    ...tiny(4_000, 1),
    { type: "raw", data: Buffer.alloc(16 * 1024, 0x3c) },
    ...tiny(1_000, 2),
    { type: "raw", data: largeRaw },
    ...tiny(4_000, 3),
  ];
  const largeIndex = 5_001;
  const image = buildAndroidSparseImage({ blockSize, chunks });
  const path = await fixture(image);
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted);
  try {
    const [entry] = await entries(reader);
    const reads = vi.spyOn(admitted.handle, "read");
    try {
      const expanded = await buffer(await reader.open(entry!));
      expect(
        expanded.equals(expandAndroidSparseChunks(blockSize, chunks)),
      ).toBe(true);
      const ranges = readRanges(reads);
      const largeStart = payloadOffset(chunks, largeIndex);
      const largeEnd = largeStart + largeRaw.length;
      expect(
        ranges.filter(
          ({ position }) => position >= largeStart && position < largeEnd,
        ),
      ).toEqual(
        Array.from({ length: 4 }, (_, index) => ({
          position: largeStart + index * WINDOW_BYTES,
          length: WINDOW_BYTES,
        })),
      );
      const smallBytes = image.length - largeRaw.length;
      expect(ranges.length - 4).toBeLessThanOrEqual(
        Math.ceil(smallBytes / (WINDOW_BYTES - 16 * 1024)) + 2,
      );
    } finally {
      reads.mockRestore();
    }
  } finally {
    await reader.close();
    await admitted.handle.close();
  }
});

it.each([
  { fileHeaderSize: 28, ranges: [{ position: 0, length: 28 }] },
  {
    fileHeaderSize: 40,
    ranges: [
      { position: 0, length: 28 },
      { position: 28, length: 12 },
    ],
  },
])(
  "refuses an expansion above the reader allowance after reading only the $fileHeaderSize-byte header",
  async ({ fileHeaderSize, ranges }) => {
    const path = await fixture(
      buildAndroidSparseImage({
        blockSize: 4,
        fileHeaderSize,
        chunks: [{ type: "dont-care", blocks: 4 }],
      }),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new AndroidSparseImageArtifactReader(
      path,
      admitted,
      undefined,
      15,
    );
    const reads = vi.spyOn(admitted.handle, "read");
    try {
      await expect(entries(reader)).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: 15,
          required_value: 16,
        },
      });
      expect(readRanges(reads)).toEqual(ranges);
    } finally {
      reads.mockRestore();
      await reader.close();
      await admitted.handle.close();
    }
  },
);

it("starts the chunk window after the header so no header byte is read twice", async () => {
  const path = await fixture(
    buildAndroidSparseImage({
      blockSize: 4,
      fileHeaderSize: 96,
      chunks: mixedAndroidSparseChunks(),
    }),
  );
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted);
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    expect(await entries(reader)).toHaveLength(1);
    const ranges = readRanges(reads);
    expect(ranges.slice(0, 2)).toEqual([
      { position: 0, length: 28 },
      { position: 28, length: 68 },
    ]);
    expect(ranges[2]?.position).toBe(96);
    for (const [index, range] of ranges.entries())
      for (const earlier of ranges.slice(0, index))
        expect(
          range.position >= earlier.position + earlier.length ||
            range.position + range.length <= earlier.position,
        ).toBe(true);
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

it("refuses a declared chunk count above the selected budget before walking chunks", async () => {
  const path = await fixture(mixedAndroidSparseImage());
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted, {
    chunk_count: 3,
  });
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    await expect(entries(reader)).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.android_sparse_image.chunk_count",
        effective_value: 3,
        unit: "count",
        required_value: 4,
        can_increase: true,
        update_mode: "parameter",
      },
    });
    expect(readRanges(reads)).toEqual([{ position: 0, length: 28 }]);
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

it("admits more than 1,048,576 valid chunks once the chunk budget is raised", async () => {
  const count = 1_048_577;
  const path = await fixture(oneBlockFillAndroidSparseImage(count));
  const refused = new AndroidSparseImageArtifactReader(
    path,
    undefined,
    undefined,
    Number.MAX_SAFE_INTEGER,
  );
  try {
    await expect(entries(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.android_sparse_image.chunk_count",
        effective_value: 1_048_576,
        required_value: count,
        can_increase: true,
      },
    });
  } finally {
    await refused.close();
  }
  const admitted = closedAfterTest(
    new AndroidSparseImageArtifactReader(path, undefined, {
      chunk_count: count,
    }),
  );
  expect(await entries(admitted)).toMatchObject([
    { path: "image.raw", declaredSize: 4 * count },
  ]);
  expect(admitted.formatMetadata()).toMatchObject({
    total_chunks: count,
    chunk_counts: { fill: count },
  });
});

it("refuses major version 2 as unsupported rather than as a container", async () => {
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(buildAndroidSparseImage({ majorVersion: 2 })),
    ),
  );
  await expect(entries(reader)).rejects.toMatchObject({
    reason: "unsupported",
  });
});

it("rejects a CRC32 chunk that declares output blocks", async () => {
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(
        buildAndroidSparseImage({
          blockSize: 4,
          chunks: [
            { type: "raw", data: Buffer.from("ABCD") },
            { type: "crc32", blocks: 1, value: 0x12345678 },
          ],
        }),
      ),
    ),
  );
  await expect(entries(reader)).rejects.toMatchObject({
    reason: "malformed",
    cause: { failure: { kind: "malformed", field: "chunk_sz", offset: 48 } },
  });
});

it("accumulates a long CRC32 chunk table across walk yields", async () => {
  const crc32Count = 600;
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(
        buildAndroidSparseImage({
          blockSize: 4,
          chunks: [
            { type: "raw", data: Buffer.from("ABCD") },
            ...Array.from({ length: crc32Count }, (_, value) => ({
              type: "crc32" as const,
              value,
            })),
          ],
        }),
      ),
    ),
  );
  const [entry] = await entries(reader);
  expect(reader.formatMetadata()).toMatchObject({
    total_chunks: crc32Count + 1,
    chunk_counts: { raw: 1, fill: 0, dont_care: 0, crc32: crc32Count },
    covered_bytes: { raw: 4, fill: 0, dont_care: 0 },
    trailing_bytes: 0,
  });
  expect(reader.formatMetadata()?.crc32_chunks).toHaveLength(
    ANDROID_SPARSE_LISTED_CHUNKS,
  );
  expect(
    (await buffer(await reader.open(entry!))).equals(Buffer.from("ABCD")),
  ).toBe(true);
});

it("fails a truncated RAW chunk as a structured truncation", async () => {
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(
        buildAndroidSparseImage({
          blockSize: 4,
          chunks: [{ type: "raw", data: Buffer.from("ABCDEFGH") }],
        }).subarray(0, -1),
      ),
    ),
  );
  await expect(entries(reader)).rejects.toMatchObject({
    reason: "truncated",
    cause: { failure: { kind: "truncated", field: "total_sz" } },
  });
});

it("streams multi-slice FILL and DONT_CARE runs between RAW chunks", async () => {
  const blockSize = 4096;
  const chunks: AndroidSparseChunkSpec[] = [
    { type: "raw", data: Buffer.alloc(blockSize * 20, 0x5a) },
    {
      type: "fill",
      blocks: 300,
      pattern: Buffer.from([0x01, 0x02, 0x03, 0x04]),
    },
    { type: "dont-care", blocks: 260 },
    { type: "raw", data: Buffer.alloc(blockSize, 0xa5) },
  ];
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(buildAndroidSparseImage({ blockSize, chunks })),
    ),
  );
  const [entry] = await entries(reader);
  const expanded = await buffer(await reader.open(entry!));
  expect(expanded.equals(expandAndroidSparseChunks(blockSize, chunks))).toBe(
    true,
  );
});

it("cancels a long DONT_CARE expansion with the caller's reason", async () => {
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(
        buildAndroidSparseImage({
          blockSize: 4096,
          chunks: [{ type: "dont-care", blocks: 4096 }],
        }),
      ),
    ),
  );
  const controller = new AbortController();
  const reason = new Error("stop sparse expansion");
  const [entry] = await entries(reader);
  const stream = await reader.open(entry!, controller.signal);
  stream.once("data", () => controller.abort(reason));
  await expect(buffer(stream)).rejects.toMatchObject({
    reason: "cancelled",
    cause: reason,
  });
});

it.each([
  {
    name: "close",
    retire: async (
      reader: AndroidSparseImageArtifactReader,
      _controller: AbortController,
    ) => {
      await reader.close();
    },
    failure: { reason: "unavailable" },
  },
  {
    name: "caller cancellation",
    retire: (
      _reader: AndroidSparseImageArtifactReader,
      controller: AbortController,
    ) => {
      controller.abort(new Error("stop undrained expansion"));
      return Promise.resolve();
    },
    failure: { reason: "cancelled" },
  },
])(
  "retires an undrained expansion above the high-water mark on $name",
  async ({ retire, failure }) => {
    const reader = new AndroidSparseImageArtifactReader(
      await fixture(
        buildAndroidSparseImage({
          blockSize: 4096,
          chunks: [{ type: "dont-care", blocks: 256 }],
        }),
      ),
    );
    const controller = new AbortController();
    let stream: Readable | undefined;
    try {
      const [entry] = await entries(reader);
      stream = await reader.open(entry!, controller.signal);
      await setImmediate();
      await setImmediate();
      expect(stream.readableLength).toBeGreaterThanOrEqual(
        stream.readableHighWaterMark,
      );
      const closed = new Promise<unknown>((resolve) => {
        stream!.once("close", () => resolve(stream!.errored));
      });
      await retire(reader, controller);
      expect(await closed).toMatchObject(failure);
      await reader.close();
    } finally {
      stream?.destroy();
      await reader.close();
    }
  },
);

it.each([
  {
    name: "close",
    retire: (reader: AndroidSparseImageArtifactReader) => reader.close(),
    closeWaits: true,
  },
  {
    name: "caller cancellation",
    retire: (
      _reader: AndroidSparseImageArtifactReader,
      controller: AbortController,
    ) => {
      controller.abort(new Error("stop held RAW read"));
      return Promise.resolve();
    },
    closeWaits: false,
  },
])(
  "waits for a held RAW read and keeps its failure on $name",
  async ({ retire, closeWaits }) => {
    const blockSize = 64 * 1024;
    const path = await fixture(
      buildAndroidSparseImage({
        blockSize,
        chunks: [{ type: "raw", data: Buffer.alloc(blockSize * 4, 0x5a) }],
      }),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new AndroidSparseImageArtifactReader(path, admitted);
    const controller = new AbortController();
    let stream: Readable | undefined;
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    let release: ((failure: Error) => void) | undefined;
    let holding = false;
    let heldStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      heldStarted = resolve;
    });
    let retiring: Promise<void> | undefined;
    const reads = vi.spyOn(admitted.handle, "read");
    try {
      const [entry] = await entries(reader);
      holding = true;
      reads.mockImplementation(((...args: Parameters<typeof nativeRead>) => {
        if (!holding) return nativeRead(...args);
        holding = false;
        heldStarted!();
        return new Promise((_resolve, reject) => {
          release = reject;
        });
      }) as typeof admitted.handle.read);
      stream = await reader.open(entry!, controller.signal);
      const closed = new Promise<unknown>((resolve) => {
        stream!.once("close", () => resolve(stream!.errored));
      });
      await awaitAcknowledgement(started, closed, "held RAW read");
      let retired = false;
      retiring = retire(reader, controller).then(() => {
        retired = true;
      });
      await setImmediate();
      await setImmediate();
      expect(stream.closed).toBe(false);
      expect(retired).toBe(!closeWaits);
      const failure = new Error("held RAW read failed");
      release!(failure);
      expect(await closed).toBe(failure);
      await retiring;
      await reader.close();
    } finally {
      holding = false;
      release?.(new Error("held RAW read released by cleanup"));
      stream?.destroy();
      try {
        await retiring?.catch(() => undefined);
        await reader.close();
      } finally {
        reads.mockRestore();
        await admitted.handle.close();
      }
    }
  },
);

it.each([
  {
    name: "close",
    retire: (reader: AndroidSparseImageArtifactReader) => reader.close(),
  },
  {
    name: "caller cancellation",
    retire: (
      _reader: AndroidSparseImageArtifactReader,
      controller: AbortController,
    ) => {
      controller.abort(new Error("stop undrained RAW run"));
      return Promise.resolve();
    },
  },
])(
  "leaves no RAW read running after an undrained stream retires on $name",
  async ({ retire }) => {
    const blockSize = 64 * 1024;
    const path = await fixture(
      buildAndroidSparseImage({
        blockSize,
        chunks: [{ type: "raw", data: Buffer.alloc(blockSize * 32, 0x5a) }],
      }),
    );
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new AndroidSparseImageArtifactReader(path, admitted);
    const controller = new AbortController();
    const nativeRead = admitted.handle.read.bind(admitted.handle);
    const held: (() => void)[] = [];
    let inFlight = 0;
    let stream: Readable | undefined;
    let retiring: Promise<void> | undefined;
    const reads = vi.spyOn(admitted.handle, "read");
    try {
      const [entry] = await entries(reader);
      let rawReads = 0;
      reads.mockImplementation((async (
        ...args: Parameters<typeof nativeRead>
      ) => {
        if (++rawReads <= 2) return nativeRead(...args);
        inFlight += 1;
        await new Promise<void>((resolve) => held.push(resolve));
        inFlight -= 1;
        return nativeRead(...args);
      }) as typeof admitted.handle.read);
      stream = await reader.open(entry!, controller.signal);
      for (let tick = 0; tick < 8; tick += 1) await setImmediate();
      const runningAtClose = new Promise<number>((resolve) => {
        stream!.once("close", () => resolve(inFlight));
      });
      retiring = retire(reader, controller);
      for (let tick = 0; tick < 8; tick += 1) await setImmediate();
      for (const resolve of held.splice(0)) resolve();
      expect(await runningAtClose).toBe(0);
      await retiring;
    } finally {
      for (const resolve of held.splice(0)) resolve();
      stream?.destroy();
      try {
        await retiring?.catch(() => undefined);
        await reader.close();
      } finally {
        reads.mockRestore();
        await admitted.handle.close();
      }
    }
  },
);

it("refuses to open an entry it did not produce", async () => {
  const reader = closedAfterTest(
    new AndroidSparseImageArtifactReader(
      await fixture(mixedAndroidSparseImage()),
    ),
  );
  const [entry] = await entries(reader);
  await expect(
    reader.open({ ...entry!, declaredSize: 4 }),
  ).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "entry-metadata",
  });
});

artifactPreparationRecoveryCases({
  image: () => mixedAndroidSparseImage(),
  createReader: (path, admitted) =>
    new AndroidSparseImageArtifactReader(path, admitted),
});

it("classifies a short raw chunk read above SMALL_PAYLOAD_BYTES as read-coverage integrity", async () => {
  const blockSize = 64 * 1024;
  const path = await fixture(
    buildAndroidSparseImage({
      blockSize,
      chunks: [{ type: "raw", data: Buffer.alloc(blockSize, 0x3c) }],
    }),
  );
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new AndroidSparseImageArtifactReader(path, admitted);
  const originalRead = admitted.handle.read.bind(admitted.handle);
  const reads = vi.spyOn(admitted.handle, "read");
  const partialBytes = 1024;
  let injectedOffset: number | null | undefined;
  let injectedLength: number | undefined;
  let failure: unknown;
  try {
    const [entry] = await entries(reader);
    reads.mockImplementation((async (
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      if (injectedOffset === undefined) {
        injectedOffset = position;
        injectedLength = length;
        return originalRead(
          buffer,
          offset,
          Math.min(partialBytes, length),
          position,
        );
      }
      return { bytesRead: 0, buffer };
    }) as typeof admitted.handle.read);
    const stream = await reader.open(entry!);
    failure = await buffer(stream).then(
      () => undefined,
      (cause: unknown) => cause,
    );
  } finally {
    reads.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
  expect(admitted.handle.fd).toBe(-1);
  expect(injectedOffset).toBe(40);
  expect(injectedLength).toBe(blockSize);
  expect(failure).toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
    message: `android-sparse-image read at byte offset 40 returned ${String(partialBytes)} bytes instead of ${String(blockSize)}.`,
  });
});
