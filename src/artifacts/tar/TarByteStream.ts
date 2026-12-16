import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { crc32, createInflateRaw, type InflateRaw } from "node:zlib";

import { readArtifactFileBytes } from "../ArtifactFileRange.js";
import { waitForAbortable } from "../../process/AbortablePromise.js";
import { assertArtifactReadActive } from "../../resources/index.js";
import { OwnerCancellation } from "../../domain/analysisErrorCore.js";
import { hasGzipMagic, TAR_BLOCK_BYTES } from "../../domain/tarFormat.js";
import { readUint16At, readUint32At } from "../../domain/binaryContainer.js";
import { isSafeByteRange } from "../../kernel/isSafeByteRange.js";
import {
  ParseFailureError,
  type ParseFailure,
} from "../../domain/parseFailure.js";

const SCAN_CHUNK_BYTES = 64 * 1024;

/** Unconsumed non-zero carrier bytes left after the stream ended. */
export interface TrailingCarrierBytes {
  readonly offset: number;
  readonly nonZeroBytes: number;
}

/**
 * The gzip carrier's own failure, which ended the decompressed tar stream
 * before the tar archive's end. The walk keeps the members read before it.
 */
export class TarStreamEnded extends ParseFailureError<
  "malformed" | "truncated"
> {
  constructor(
    failure: Extract<
      ParseFailure,
      { readonly kind: "malformed" | "truncated" }
    >,
    cause: unknown,
  ) {
    super(failure, { cause });
    this.name = "TarStreamEnded";
  }
}

/**
 * The tar byte stream: the carrier itself, or its gzip decompression. Reads
 * return fewer bytes only at the end of the stream.
 */
export interface TarByteStream {
  /** Offset in the tar stream (the decompressed stream for gzip). */
  readonly position: number;
  read(length: number, signal?: AbortSignal): Promise<Buffer>;
  /** Advance up to `length` bytes; returns the bytes skipped. */
  skip(length: number, signal?: AbortSignal): Promise<number>;
  /**
   * Count non-zero carrier bytes left after the stream reached EOF (for
   * example, data appended after zero padding following a gzip member).
   */
  trailingCarrierNonZero(signal?: AbortSignal): Promise<TrailingCarrierBytes>;
  close(): void;
}

/** Positional reads of an uncompressed tar carrier. */
export class PlainTarStream implements TarByteStream {
  #position = 0;
  #readEnd = 0;
  #headers: Buffer | undefined;

  constructor(
    private readonly handle: Pick<FileHandle, "read">,
    private readonly size: number,
  ) {}

  get position(): number {
    return this.#position;
  }

  async read(length: number, signal?: AbortSignal): Promise<Buffer> {
    const available = Math.min(length, this.size - this.#position);
    const buffered = this.#readEnd - this.#position;
    if (
      this.#headers !== undefined &&
      buffered <= this.#headers.length &&
      available > 0 &&
      available <= buffered &&
      isSafeByteRange(this.#position, available)
    ) {
      assertArtifactReadActive(signal);
      const start = this.#headers.length - buffered;
      this.#position += available;
      return this.#headers.subarray(start, start + available);
    }
    // Probe the first header and large jumps individually. Double the window
    // for adjacent blocks up to one scan chunk.
    const adjacent =
      this.#position > 0 &&
      buffered >= -TAR_BLOCK_BYTES &&
      length === TAR_BLOCK_BYTES;
    const bytes = await readArtifactFileBytes(
      "tar",
      this.handle,
      this.#position,
      adjacent
        ? Math.min(
            (this.#headers?.length ?? TAR_BLOCK_BYTES) * 2,
            SCAN_CHUNK_BYTES,
            this.size - this.#position,
          )
        : available,
      this.size,
      signal,
    );
    this.#readEnd = this.#position + bytes.length;
    this.#position += available;
    if (bytes.length === available) {
      this.#headers = undefined;
      return bytes;
    }
    this.#headers = bytes;
    return bytes.subarray(0, available);
  }

  async skip(length: number, signal?: AbortSignal): Promise<number> {
    assertArtifactReadActive(signal);
    const skipped = Math.min(length, this.size - this.#position);
    this.#position += skipped;
    return skipped;
  }

  trailingCarrierNonZero(): Promise<TrailingCarrierBytes> {
    return Promise.resolve({ offset: this.#position, nonZeroBytes: 0 });
  }

  close(): void {
    this.#position = this.size;
    this.#headers = undefined;
  }
}

/** RFC 1952 header flags (FLG). */
const GZIP_FHCRC = 0x02;
const GZIP_FEXTRA = 0x04;
const GZIP_FNAME = 0x08;
const GZIP_FCOMMENT = 0x10;
const GZIP_RESERVED_FLAGS = 0xe0;
/** RFC 1952 member trailer: CRC32 and ISIZE. */
const GZIP_TRAILER_BYTES = 8;

/** A carrier failure worded and coded as zlib reports the same fact. */
const zlibFailure = (
  code: "Z_BUF_ERROR" | "Z_DATA_ERROR",
  message: string,
): Error => Object.assign(new Error(message), { code });

/** The decompressed size and CRC32 of one inflated member. */
interface InflatedMember {
  readonly consumed: number;
  readonly crc: number;
  readonly bytes: number;
}

/** Decompressed bytes queued before the inflater is paused. */
const QUEUE_HIGH_WATER_BYTES = 1024 * 1024;

/**
 * The RFC 1952 decompression of a gzip carrier, pulled on demand. Every
 * decompressed byte is charged before it is used, so expansion stays within
 * the caller's plaintext-work allowance.
 *
 * Members are framed here and inflated as raw deflate, so the trailer of each
 * member is checked only after all of its data was delivered, and the stream
 * ends where the last member ends. Bytes after a member that do not start
 * another member are left for `trailingCarrierNonZero`; zlib's gunzip would
 * instead read any non-zero byte as a new header and fail, dropping the
 * output of that write.
 *
 * Output is queued from `data` events rather than read through the stream's
 * iterator: destroying a paused stream would drop data zlib already produced.
 * Bytes that arrived before a failure are therefore served first, and the
 * failure follows them. The queue is bounded by pausing the inflater, and
 * every chunk is charged when zlib produces it, before it is queued.
 */
export class GzipTarStream implements TarByteStream {
  #position = 0;
  #pending: Buffer = Buffer.alloc(0);
  readonly #handle: Pick<FileHandle, "read">;
  readonly #size: number;
  #inflater: InflateRaw | undefined;
  /** The carrier bytes read last, kept so member framing never rereads them. */
  #window: Buffer = Buffer.alloc(0);
  #windowStart = 0;
  readonly #queue: Buffer[] = [];
  #queuedBytes = 0;
  #consumedCarrierBytes = 0;
  #state: "open" | "ended" | { readonly failure: unknown } = "open";
  #wake: (() => void) | undefined;
  readonly #closeSignal = new AbortController();

  constructor(
    handle: Pick<FileHandle, "read">,
    size: number,
    private readonly charge: (bytes: number) => void,
  ) {
    this.#handle = handle;
    this.#size = size;
    void this.#decompress().then(
      (end) => {
        if (this.#state === "open" && end !== undefined) {
          this.#consumedCarrierBytes = end;
          this.#state = "ended";
        }
        this.#notify();
      },
      (failure: unknown) => {
        if (this.#state === "open") this.#state = { failure };
        this.#notify();
      },
    );
  }

  /** Inflate members until the carrier's bytes stop starting one; returns where the last ended. */
  async #decompress(): Promise<number | undefined> {
    let offset = 0;
    do {
      const body = await this.#memberBody(offset);
      if (body === undefined || this.#closeSignal.signal.aborted)
        return undefined;
      const member = await this.#inflateMember(body);
      if (member === undefined) return undefined;
      offset = body + member.consumed;
      const trailer = await this.#carrierBytes(offset, GZIP_TRAILER_BYTES);
      if (trailer.length < GZIP_TRAILER_BYTES)
        throw zlibFailure("Z_BUF_ERROR", "unexpected end of file");
      if (readUint32At(trailer, 0, true) !== member.crc)
        throw zlibFailure("Z_DATA_ERROR", "incorrect data check");
      if (readUint32At(trailer, 4, true) !== member.bytes % 0x1_0000_0000)
        throw zlibFailure("Z_DATA_ERROR", "incorrect length check");
      offset += GZIP_TRAILER_BYTES;
    } while (
      this.#state === "open" &&
      !this.#closeSignal.signal.aborted &&
      hasGzipMagic(await this.#carrierBytes(offset, 3))
    );
    return offset;
  }

  /**
   * Carrier bytes from `offset`, fewer only at the carrier's end. With
   * `partial`, the bytes already read from `offset` are enough. Reads move
   * forward through the carrier, so each is at least a scan chunk and its
   * unused tail serves the next member's framing and data.
   */
  async #carrierBytes(
    offset: number,
    length: number,
    partial = false,
  ): Promise<Buffer> {
    const wanted = Math.max(0, Math.min(length, this.#size - offset));
    const at = offset - this.#windowStart;
    if (at >= 0 && at <= this.#window.length) {
      const held = this.#window.subarray(at, at + wanted);
      if (held.length === wanted || (partial && held.length > 0)) return held;
    }
    this.#window = await readArtifactFileBytes(
      "tar",
      this.#handle,
      offset,
      Math.max(wanted, Math.min(SCAN_CHUNK_BYTES, this.#size - offset)),
      this.#size,
      this.#closeSignal.signal,
    );
    this.#windowStart = offset;
    return this.#window.subarray(0, wanted);
  }

  /**
   * Where the member at `offset` starts its deflate data, past its RFC 1952
   * header; `undefined` when the stream was closed during the header.
   */
  async #memberBody(offset: number): Promise<number | undefined> {
    let position = offset;
    let headerCrc = 0;
    const take = async (length: number): Promise<Buffer> => {
      const bytes = await this.#carrierBytes(position, length);
      if (bytes.length < length)
        throw zlibFailure("Z_BUF_ERROR", "unexpected end of file");
      headerCrc = crc32(bytes, headerCrc);
      position += length;
      return bytes;
    };
    const fixed = await take(10);
    if (fixed[0] !== 0x1f || fixed[1] !== 0x8b)
      throw zlibFailure("Z_DATA_ERROR", "incorrect header check");
    if (fixed[2] !== 0x08)
      throw zlibFailure("Z_DATA_ERROR", "unknown compression method");
    const flags = fixed[3]!;
    if ((flags & GZIP_RESERVED_FLAGS) !== 0)
      throw zlibFailure("Z_DATA_ERROR", "unknown header flags set");
    if ((flags & GZIP_FEXTRA) !== 0)
      await take(readUint16At(await take(2), 0, true));
    for (const flag of [GZIP_FNAME, GZIP_FCOMMENT]) {
      if ((flags & flag) === 0) continue;
      // Names and comments end at a zero byte and are not otherwise bounded.
      for (;;) {
        if (this.#closeSignal.signal.aborted) return undefined;
        const chunk = await this.#carrierBytes(
          position,
          SCAN_CHUNK_BYTES,
          true,
        );
        if (chunk.length === 0)
          throw zlibFailure("Z_BUF_ERROR", "unexpected end of file");
        const zero = chunk.indexOf(0);
        await take(zero < 0 ? chunk.length : zero + 1);
        if (zero >= 0) break;
      }
    }
    if ((flags & GZIP_FHCRC) !== 0) {
      const expected = headerCrc & 0xffff;
      if (readUint16At(await take(2), 0, true) !== expected)
        throw zlibFailure("Z_DATA_ERROR", "header crc mismatch");
    }
    return position;
  }

  /** Inflate one member's deflate data; `undefined` when the stream stopped first. */
  #inflateMember(start: number): Promise<InflatedMember | undefined> {
    if (start >= this.#size)
      return Promise.reject(
        zlibFailure("Z_BUF_ERROR", "unexpected end of file"),
      );
    const inflater = createInflateRaw();
    this.#inflater = inflater;
    let crc = 0;
    let bytes = 0;
    let ended = false;
    return new Promise((resolve, reject) => {
      inflater.on("data", (chunk: Buffer) => {
        if (this.#state !== "open") return;
        // Charge expansion as zlib produces it, so bytes queued for an idle
        // reader can never exceed the allowance.
        try {
          this.charge(chunk.length);
        } catch (failure: unknown) {
          this.#state = { failure };
          inflater.destroy();
          this.#notify();
          return;
        }
        crc = crc32(chunk, crc);
        bytes += chunk.length;
        this.#queue.push(chunk);
        this.#queuedBytes += chunk.length;
        if (this.#queuedBytes > QUEUE_HIGH_WATER_BYTES) inflater.pause();
        this.#notify();
      });
      inflater.once("end", () => {
        ended = true;
        resolve({ consumed: inflater.bytesWritten, crc, bytes });
        // Input written past the deflate data's end stays unused.
        inflater.destroy();
      });
      inflater.once("error", (failure) => {
        if (!ended) reject(failure);
      });
      inflater.once("close", () => resolve(undefined));
      // Feed one carrier chunk at a time, so the chunk holding the member's
      // end is still the held window when the next member is framed.
      const feed = async (): Promise<void> => {
        for (let position = start; !ended && !inflater.destroyed;) {
          if (position >= this.#size) {
            inflater.end();
            return;
          }
          const chunk = await this.#carrierBytes(
            position,
            SCAN_CHUNK_BYTES,
            true,
          );
          if (ended || inflater.destroyed) return;
          position += chunk.length;
          await new Promise<void>((written) => {
            // A write failure is reported by the inflater's error event.
            inflater.write(chunk, () => written());
          });
        }
      };
      feed().catch((failure: unknown) => {
        if (!ended) reject(failure);
        inflater.destroy();
      });
    });
  }

  get position(): number {
    return this.#position;
  }

  async read(length: number, signal?: AbortSignal): Promise<Buffer> {
    const parts: Buffer[] = [];
    let collected = 0;
    while (collected < length) {
      const chunk = await this.#take(length - collected, signal);
      if (chunk === undefined) break;
      parts.push(chunk);
      collected += chunk.length;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, collected);
  }

  async skip(length: number, signal?: AbortSignal): Promise<number> {
    let skipped = 0;
    while (skipped < length) {
      const chunk = await this.#take(length - skipped, signal);
      if (chunk === undefined) break;
      skipped += chunk.length;
    }
    return skipped;
  }

  async trailingCarrierNonZero(
    signal?: AbortSignal,
  ): Promise<TrailingCarrierBytes> {
    const offset = this.#consumedCarrierBytes;
    if (offset >= this.#size) return { offset, nonZeroBytes: 0 };
    let nonZeroBytes = 0;
    for (let position = offset, chunks = 0; position < this.#size; chunks++) {
      if (chunks % 64 === 63) await setImmediate();
      assertArtifactReadActive(signal);
      const chunk = await readArtifactFileBytes(
        "tar",
        this.#handle,
        position,
        Math.min(SCAN_CHUNK_BYTES, this.#size - position),
        this.#size,
        signal,
      );
      if (chunk.length === 0) break;
      for (const byte of chunk) if (byte !== 0) nonZeroBytes++;
      position += chunk.length;
    }
    return { offset, nonZeroBytes };
  }

  close(): void {
    this.#closeSignal.abort(OwnerCancellation.ownerClosed);
    this.#pending = Buffer.alloc(0);
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#inflater?.destroy();
    this.#notify();
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  async #next(signal: AbortSignal | undefined): Promise<Buffer | undefined> {
    for (;;) {
      assertArtifactReadActive(signal);
      const chunk = this.#queue.shift();
      if (chunk !== undefined) {
        this.#queuedBytes -= chunk.length;
        if (this.#queuedBytes <= QUEUE_HIGH_WATER_BYTES / 2)
          this.#inflater?.resume();
        return chunk;
      }
      if (this.#closeSignal.signal.aborted) return undefined;
      const state = this.#state;
      if (state === "ended") return undefined;
      if (state !== "open") {
        // Report the failure once; later reads see the end of the stream.
        this.#state = "ended";
        throw gzipStreamFailure(state.failure, this.#position);
      }
      this.#inflater?.resume();
      // The next iteration reports cancellation without closing the inflater.
      let wake!: () => void;
      const pending = new Promise<void>((resolve) => {
        wake = resolve;
      });
      this.#wake = wake;
      try {
        await waitForAbortable(pending, signal);
      } finally {
        if (this.#wake === wake) this.#wake = undefined;
      }
    }
  }

  async #take(
    length: number,
    signal: AbortSignal | undefined,
  ): Promise<Buffer | undefined> {
    assertArtifactReadActive(signal);
    if (this.#pending.length === 0) {
      const next = await this.#next(signal);
      if (next === undefined) return undefined;
      this.#pending = next;
    }
    const chunk = this.#pending.subarray(0, length);
    this.#pending = this.#pending.subarray(chunk.length);
    this.#position += chunk.length;
    return chunk;
  }
}

/** A zlib failure is a fact about the carrier; other failures stay primary. */
const gzipStreamFailure = (cause: unknown, position: number): unknown => {
  const code =
    cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
  if (code === "Z_BUF_ERROR")
    return new TarStreamEnded(
      {
        kind: "truncated",
        format: "gzip",
        detail: `gzip stream ends before its end marker after ${String(position)} decompressed byte(s)`,
      },
      cause,
    );
  if (code !== undefined && code.startsWith("Z_"))
    return new TarStreamEnded(
      {
        kind: "malformed",
        format: "gzip",
        detail: `gzip stream is malformed after ${String(position)} decompressed byte(s): ${(cause as Error).message}`,
      },
      cause,
    );
  return cause;
};
