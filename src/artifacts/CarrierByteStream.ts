import type { FileHandle } from "node:fs/promises";
import { pipeline, Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { createGunzip, type Gunzip } from "node:zlib";

import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { assertArtifactReadActive } from "../resources/index.js";
import {
  ParseFailureError,
  type ParseFailure,
} from "../domain/parseFailure.js";

const SCAN_CHUNK_BYTES = 64 * 1024;

/** Unconsumed non-zero carrier bytes left after the stream ended. */
export interface TrailingCarrierBytes {
  readonly offset: number;
  readonly nonZeroBytes: number;
}

/**
 * The gzip carrier's own failure, which ended the decompressed archive stream
 * before the archive's end. A walk keeps the members read before it.
 */
export class CarrierStreamEnded extends ParseFailureError<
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
    this.name = "CarrierStreamEnded";
  }
}

/**
 * An archive byte stream read from a file: the carrier's bytes from a start
 * offset, or the gzip decompression of a member starting there. Tar and cpio
 * walk these. Reads return fewer bytes only at the end of the stream.
 */
export interface CarrierByteStream {
  /** Offset in the stream (the decompressed stream for gzip), from its start. */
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

/** Where a stream starts in its file, and the format named in read failures. */
export interface CarrierStreamOrigin {
  readonly format: string;
  /** File offset of the stream's first byte; 0 by default. */
  readonly start?: number;
}

/** Positional reads of an uncompressed carrier from its start offset. */
export class PlainCarrierStream implements CarrierByteStream {
  #position = 0;
  readonly #format: string;
  readonly #start: number;

  constructor(
    private readonly handle: Pick<FileHandle, "read">,
    private readonly size: number,
    origin: CarrierStreamOrigin,
  ) {
    this.#format = origin.format;
    this.#start = origin.start ?? 0;
  }

  get position(): number {
    return this.#position;
  }

  async read(length: number, signal?: AbortSignal): Promise<Buffer> {
    const at = this.#start + this.#position;
    const available = Math.max(0, Math.min(length, this.size - at));
    const bytes = await readArtifactFileBytes(
      this.#format,
      this.handle,
      at,
      available,
      this.size,
      signal,
    );
    this.#position += bytes.length;
    return bytes;
  }

  skip(length: number): Promise<number> {
    const skipped = Math.max(
      0,
      Math.min(length, this.size - this.#start - this.#position),
    );
    this.#position += skipped;
    return Promise.resolve(skipped);
  }

  trailingCarrierNonZero(): Promise<TrailingCarrierBytes> {
    return Promise.resolve({
      offset: this.#start + this.#position,
      nonZeroBytes: 0,
    });
  }

  close(): void {
    this.#position = this.size - this.#start;
  }
}

/** RFC 1952 member trailer: CRC32 and ISIZE. */
const GZIP_TRAILER_BYTES = 8;

/**
 * The carrier's bytes from `start`, with the final 8 in a write of their own.
 * zlib emits no output for a write that ends in a failed trailer check, so
 * separating the last member's trailer keeps its decompressed data observable.
 */
async function* compressedInput(
  handle: Pick<FileHandle, "read">,
  start: number,
  size: number,
): AsyncGenerator<Buffer> {
  const split = Math.max(start, size - GZIP_TRAILER_BYTES);
  if (split > start)
    yield* readFileHandleChunks(handle, { start, end: split - 1 });
  if (size > split)
    yield* readFileHandleChunks(handle, { start: split, end: size - 1 });
}

/** Decompressed bytes queued before the inflater is paused. */
const QUEUE_HIGH_WATER_BYTES = 1024 * 1024;

/**
 * The RFC 1952 decompression of a gzip carrier, pulled on demand. Every
 * decompressed byte is charged before it is used, so expansion stays within
 * the caller's plaintext-work allowance.
 *
 * Output is queued from `data` events rather than read through the stream's
 * iterator: zlib can report a damaged trailer in the same input chunk that
 * produced the data, and destroying a paused stream would drop that data.
 * Bytes that arrived before a failure are therefore served first, and the
 * failure follows them. The queue is bounded by pausing the inflater, and
 * every chunk is charged when zlib produces it, before it is queued.
 */
export class GzipCarrierStream implements CarrierByteStream {
  #position = 0;
  readonly #format: string;
  readonly #start: number;
  #pending: Buffer = Buffer.alloc(0);
  readonly #handle: Pick<FileHandle, "read">;
  readonly #size: number;
  readonly #gunzip: Gunzip;
  readonly #output: Readable;
  readonly #queue: Buffer[] = [];
  #queuedBytes = 0;
  #consumedCarrierBytes = 0;
  #state: "open" | "ended" | { readonly failure: unknown } = "open";
  #wake: (() => void) | undefined;
  #closed = false;

  constructor(
    handle: Pick<FileHandle, "read">,
    size: number,
    private readonly charge: (bytes: number) => void,
    origin: CarrierStreamOrigin,
  ) {
    this.#handle = handle;
    this.#size = size;
    this.#format = origin.format;
    this.#start = origin.start ?? 0;
    const gunzip = createGunzip();
    this.#gunzip = gunzip;
    this.#output = pipeline(
      Readable.from(compressedInput(handle, this.#start, size)),
      gunzip,
      // The error event below records the failure for the reader.
      () => undefined,
    );
    this.#output.on("data", (chunk: Buffer) => {
      if (this.#state !== "open") return;
      // Charge expansion as zlib produces it, so bytes queued for an idle
      // reader can never exceed the allowance.
      try {
        this.charge(chunk.length);
      } catch (failure: unknown) {
        this.#state = { failure };
        this.#output.destroy();
        this.#notify();
        return;
      }
      this.#queue.push(chunk);
      this.#queuedBytes += chunk.length;
      if (this.#queuedBytes > QUEUE_HIGH_WATER_BYTES) this.#output.pause();
      this.#notify();
    });
    this.#output.once("end", () => {
      if (this.#state === "open") {
        this.#consumedCarrierBytes = this.#start + this.#gunzip.bytesWritten;
        this.#state = "ended";
      }
      this.#notify();
    });
    this.#output.once("error", (failure: unknown) => {
      if (this.#state === "open") this.#state = { failure };
      this.#notify();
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

  /**
   * File offset just past the gzip stream once it ended: where a carrier that
   * concatenates further data continues. `undefined` before the end.
   */
  get carrierEnd(): number | undefined {
    return this.#state === "ended" && this.#consumedCarrierBytes > 0
      ? this.#consumedCarrierBytes
      : undefined;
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
        this.#format,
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
    this.#closed = true;
    this.#pending = Buffer.alloc(0);
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#output.destroy();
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
          this.#output.resume();
        return chunk;
      }
      if (this.#closed) return undefined;
      const state = this.#state;
      if (state === "ended") return undefined;
      if (state !== "open") {
        // Report the failure once; later reads see the end of the stream.
        this.#state = "ended";
        throw gzipStreamFailure(state.failure, this.#position);
      }
      this.#output.resume();
      // Cancellation wakes the wait too; the loop then raises it.
      await new Promise<void>((resolve) => {
        const onAbort = (): void => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
    }
  }

  async #take(
    length: number,
    signal: AbortSignal | undefined,
  ): Promise<Buffer | undefined> {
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
    return new CarrierStreamEnded(
      {
        kind: "truncated",
        format: "gzip",
        detail: `gzip stream ends before its end marker after ${String(position)} decompressed byte(s)`,
      },
      cause,
    );
  if (code !== undefined && code.startsWith("Z_"))
    return new CarrierStreamEnded(
      {
        kind: "malformed",
        format: "gzip",
        detail: `gzip stream is malformed after ${String(position)} decompressed byte(s): ${(cause as Error).message}`,
      },
      cause,
    );
  return cause;
};
