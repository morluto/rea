/** Nuitka member content streams.
 *
 * KAX members are direct file ranges; KAY per-file members decompress one
 * independent zstd frame that must be consumed exactly and match the
 * declared size. KAY global (and compressed TOC body) members are windows
 * into one zstd frame that zstd cannot seek: the reader therefore reads and
 * inflates the whole frame once per reader (`readKayGlobalFrame` +
 * `inflateKayGlobalFrame`) and retains the plaintext, so every open slices
 * that buffer instead of replaying the frame prefix up to its member. The
 * retained plaintext is charged once to the `expanded_bytes` budget by the
 * reader, while the declared size bounds the single member
 * (`member_bytes`). Per-member CRC32 is computed over the delivered bytes
 * and reported to the reader's verifier when the member completes; the
 * reader owns the declared-value policy.
 */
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
  /** Charged for every decompressed byte of a per-file member frame. */
  readonly chargeExpanded: (bytes: number) => void;
  /**
   * Invoked once with the CRC32 of the delivered member bytes after the
   * member completed successfully; throwing from it fails the stream typed.
   */
  readonly verifyMemberCrc32?: (actualCrc32: number) => void;
}

const memberLimitFailure = (limit: number): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "limit",
    `The Nuitka member declares more bytes than the ${limit}-byte member_bytes budget allows`,
    { boundary: "file-size" },
  );

/** Node reports a zlib or zstd stream fault with a `Z_*` or `ZSTD_error_*` code. */
const isCompressionFailure = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string" &&
  /^(Z_|ZSTD_error)/u.test(cause.code);

/** A failed frame decode is the owner's malformed fact; any other untyped
 * failure, such as a host read error, says nothing about the bytes and is `io`. */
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

/** CRC32 pipe for KAX plaintext ranges; verify failures fail the stream typed. */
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
  // The returned stream owns the whole chain: a consumer that closes the
  // verified stage early must not leave the file-range reader draining.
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

/** Sequential file range as a Readable; fails typed when the file ends early. */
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
  // Manual wiring keeps every failure typed: a native zstd or file error is
  // mapped once at its source instead of surfacing through the pipeline.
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
  // The returned stream owns every stage: closing it early (a replay stop, a
  // write failure, or a limit) releases the native decompressor and the
  // upstream file-range reader instead of waiting for garbage collection.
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

/** Reads one whole stored zstd frame (a KAY global or compressed TOC body)
 * from the carrier; fails typed when the file ends inside the declared
 * range. The frame length was already admitted under `payload_bytes`. */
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

/** The KAY parser's own allowance name: the load phase admitted the same
 * frame under that ceiling, so a refusal here only forwards it. */
const KAY_GLOBAL_FRAME_ALLOWANCE_NAME = "Nuitka KAY global frame";

/** Inflates a whole frame under the fixed allowance: a larger frame fails
 * before its output exists instead of after it was materialized.
 * `maxOutputLength` exists so the ceiling itself stays unit-testable. */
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

/** A member window sliced from the retained frame plaintext. The plaintext
 * was inflated and charged once by the reader, so nothing is decompressed
 * or charged here; the declared size bounds the window (`member_bytes`). */
export const nuitkaKayGlobalMemberStream = (
  plain: Buffer,
  memberStart: number,
  declaredSize: number,
  signal: AbortSignal,
  limits: NuitkaMemberStreamLimits,
): Readable => {
  preflight(declaredSize, signal, limits);
  // The frame ends inside the member: its declared size is contradicted.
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
