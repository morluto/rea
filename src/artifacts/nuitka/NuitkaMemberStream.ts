import { Readable, Transform } from "node:stream";
import type { FileHandle } from "node:fs/promises";
import {
  crc32 as zlibCrc32,
  createZstdDecompress,
  zstdDecompressSync,
} from "node:zlib";

import {
  ArtifactReaderFailure,
  abortIfNeeded,
  malformedArtifact,
  truncatedArtifact,
} from "../../resources/index.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { NUITKA_KAY_MAX_DECOMPRESSED_BYTES } from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import { zstdOutputLimitReached } from "../../domain/nuitka/zstdOutputLimit.js";

const READ_CHUNK_BYTES = 1 << 20;

export interface NuitkaMemberStreamLimits {
  readonly memberBytesLimit: number;
  readonly chargeExpanded: (bytes: number) => void;
  readonly verifyMemberCrc32?: (actualCrc32: number) => void;
}

const memberLimitFailure = (limit: number): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "limit",
    `The Nuitka member declares more bytes than the ${limit}-byte member_bytes budget allows`,
    { boundary: "file-size" },
  );

const isCompressionFailure = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string" &&
  /^(Z_|ZSTD_error)/u.test(cause.code);

const asFailure = (cause: unknown): ArtifactReaderFailure =>
  cause instanceof ArtifactReaderFailure
    ? cause
    : isCompressionFailure(cause)
      ? malformedArtifact(
          "nuitka",
          `Nuitka member content failed: ${errorMessage(cause)}`,
          { cause },
        )
      : new ArtifactReaderFailure(
          "io",
          `Nuitka member content could not be read: ${errorMessage(cause)}`,
          { cause },
        );

const memberCrc32 = (): {
  update: (chunk: Buffer) => void;
  get: () => number;
} => {
  let value = 0;
  return {
    update: (chunk: Buffer): void => {
      value = zlibCrc32(chunk, value);
    },
    get: (): number => value,
  };
};

const verifyCrc32 = (
  limits: NuitkaMemberStreamLimits,
  crc: { get: () => number },
): void => {
  limits.verifyMemberCrc32?.(crc.get());
};

const crcVerifiedPipe = (
  source: Readable,
  limits: NuitkaMemberStreamLimits,
): Readable => {
  const crc = memberCrc32();
  const verified = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      crc.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      try {
        verifyCrc32(limits, crc);
        callback();
      } catch (cause: unknown) {
        callback(asFailure(cause));
      }
    },
  });
  source.on("error", (cause: unknown) => verified.destroy(asFailure(cause)));
  verified.once("close", () => {
    if (!source.destroyed) source.destroy();
  });
  return source.pipe(verified);
};

const preflight = (
  declaredSize: number,
  signal: AbortSignal,
  limits: NuitkaMemberStreamLimits,
): void => {
  abortIfNeeded(signal);
  if (declaredSize > limits.memberBytesLimit)
    throw memberLimitFailure(limits.memberBytesLimit);
};

const fileRangeStream = (
  handle: FileHandle,
  offset: number,
  length: number,
  signal: AbortSignal,
): Readable => {
  let position = offset;
  const end = offset + length;
  const stream = new Readable();
  let draining = false;
  const fail = (cause: unknown): void => {
    stream.destroy(asFailure(cause));
  };
  const fill = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (position < end) {
        abortIfNeeded(signal);
        const want = Math.min(READ_CHUNK_BYTES, end - position);
        const buffer = Buffer.allocUnsafe(want);
        const read = await handle.read(buffer, 0, want, position);
        if (read.bytesRead === 0)
          throw truncatedArtifact(
            "nuitka",
            `The Nuitka carrier ended at offset ${position} with ${end - position} declared member bytes left`,
            {
              offset,
              availableBytes: position - offset,
              requiredBytes: length,
            },
          );
        position += read.bytesRead;
        draining = stream.push(
          read.bytesRead === want ? buffer : buffer.subarray(0, read.bytesRead),
        );
        if (!draining) return;
      }
      stream.push(null);
    } catch (cause: unknown) {
      fail(cause);
    } finally {
      draining = false;
    }
  };
  stream._read = () => {
    void fill();
  };
  return stream;
};

export const nuitkaKaxMemberStream = (
  handle: FileHandle,
  fileOffset: number,
  declaredSize: number,
  signal: AbortSignal,
  limits: NuitkaMemberStreamLimits,
): Readable => {
  preflight(declaredSize, signal, limits);
  const range = fileRangeStream(handle, fileOffset, declaredSize, signal);
  return limits.verifyMemberCrc32 === undefined
    ? range
    : crcVerifiedPipe(range, limits);
};

export const nuitkaPerFileFrameMemberStream = (
  handle: FileHandle,
  frameOffset: number,
  frameLength: number,
  declaredSize: number,
  signal: AbortSignal,
  limits: NuitkaMemberStreamLimits,
): Readable => {
  preflight(declaredSize, signal, limits);
  const inflate = createZstdDecompress();
  const crc = memberCrc32();
  let produced = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        abortIfNeeded(signal);
        limits.chargeExpanded(chunk.length);
        produced += chunk.length;
        crc.update(chunk);
        if (produced > declaredSize)
          throw new ArtifactReaderFailure(
            "integrity",
            `The KAY per-file frame decompressed beyond the declared ${declaredSize} bytes`,
            { integrityCheck: "declared-size" },
          );
        callback(null, chunk);
      } catch (cause: unknown) {
        callback(asFailure(cause));
      }
    },
    flush(callback) {
      void (async () => {
        abortIfNeeded(signal);
        if (inflate.bytesWritten !== frameLength)
          throw new ArtifactReaderFailure(
            "integrity",
            `The KAY per-file frame consumed ${inflate.bytesWritten} of the declared ${frameLength} compressed bytes`,
            { integrityCheck: "read-coverage" },
          );
        if (produced !== declaredSize)
          throw new ArtifactReaderFailure(
            "integrity",
            `The KAY per-file frame decompressed to ${produced} instead of the declared ${declaredSize} bytes`,
            { integrityCheck: "declared-size" },
          );
        verifyCrc32(limits, crc);
      })().then(
        () => callback(),
        (cause: unknown) => callback(asFailure(cause)),
      );
    },
  });
  const source = fileRangeStream(handle, frameOffset, frameLength, signal);
  const failTyped = (cause: unknown): void => {
    const failure = asFailure(cause);
    if (!source.destroyed) source.destroy(failure);
    inflate.destroy(failure);
    guard.destroy(failure);
  };
  const onAbort = (): void =>
    failTyped(
      new ArtifactReaderFailure("cancelled", "Nuitka member read cancelled", {
        cause: signal.reason,
      }),
    );
  signal.addEventListener("abort", onAbort, { once: true });
  guard.once("close", () => {
    signal.removeEventListener("abort", onAbort);
    if (!source.destroyed) source.destroy();
    if (!inflate.destroyed) inflate.destroy();
  });
  inflate.on("error", failTyped);
  source.on("error", failTyped);
  source.pipe(inflate);
  inflate.pipe(guard);
  return guard;
};

export const readKayGlobalFrame = async (
  handle: FileHandle,
  frameOffset: number,
  frameLength: number,
  signal: AbortSignal,
): Promise<Buffer> => {
  abortIfNeeded(signal);
  const frame = Buffer.alloc(frameLength);
  let filled = 0;
  while (filled < frame.length) {
    abortIfNeeded(signal);
    const read = await handle.read(
      frame,
      filled,
      frame.length - filled,
      frameOffset + filled,
    );
    if (read.bytesRead === 0)
      throw truncatedArtifact(
        "nuitka",
        `The Nuitka carrier ended at offset ${frameOffset + filled} with ${frame.length - filled} declared frame bytes left`,
        {
          offset: frameOffset,
          availableBytes: filled,
          requiredBytes: frame.length,
        },
      );
    filled += read.bytesRead;
  }
  return frame;
};

const KAY_GLOBAL_FRAME_ALLOWANCE_NAME = "Nuitka KAY global frame";

export const inflateKayGlobalFrame = (
  frame: Buffer,
  maxOutputLength: number = NUITKA_KAY_MAX_DECOMPRESSED_BYTES,
): Buffer => {
  try {
    return zstdDecompressSync(frame, { maxOutputLength });
  } catch (cause: unknown) {
    if (zstdOutputLimitReached(cause))
      throw new ArtifactReaderFailure(
        "limit",
        `The KAY global frame decompresses beyond the ${maxOutputLength}-byte fixed allowance`,
        {
          fixedAllowance: {
            name: KAY_GLOBAL_FRAME_ALLOWANCE_NAME,
            kind: "parser",
            limit: maxOutputLength,
            unit: "bytes",
          },
        },
      );
    throw malformedArtifact(
      "nuitka",
      `The KAY global frame failed to decompress: ${errorMessage(cause)}`,
      { cause },
    );
  }
};

export const nuitkaKayGlobalMemberStream = (
  plain: Buffer,
  memberStart: number,
  declaredSize: number,
  signal: AbortSignal,
  limits: NuitkaMemberStreamLimits,
): Readable => {
  preflight(declaredSize, signal, limits);
  if (memberStart + declaredSize > plain.length)
    throw new ArtifactReaderFailure(
      "integrity",
      `The KAY global frame decompressed only to ${plain.length} bytes while member content through ${memberStart + declaredSize} was owed`,
      { integrityCheck: "declared-size" },
    );
  const source: Readable = Readable.from([
    plain.subarray(memberStart, memberStart + declaredSize),
  ]);
  return limits.verifyMemberCrc32 === undefined
    ? source
    : crcVerifiedPipe(source, limits);
};
