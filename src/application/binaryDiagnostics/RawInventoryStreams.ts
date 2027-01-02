import { constants, inflateSync } from "node:zlib";

import type { ByteSource } from "../../domain/byteSource.js";
import {
  isZlibHeader,
  MAX_RAW_INVENTORY_CANDIDATES,
  type RawInventoryCandidate,
  type RawInventoryProbeBudget,
  type RawInventoryScan,
} from "../../domain/native/rawInventory.js";
import { systemCodeFromError } from "../../kernel/reportedSystemCode.js";
import {
  probeCompressedStream,
  type CompressedStreamBudget,
  type CompressedStreamFormat,
} from "./CompressedStreamProbe.js";
import type { FileRangeReader, FileWindow } from "./WindowedFileInspection.js";

const SEARCH_CHUNK_BYTES = 16_384;
const PRECHECK_INPUT_BYTES = 512;
const PRECHECK_OUTPUT_BYTES = 1024;

interface StreamPassInput {
  readonly scan: RawInventoryScan;
  readonly window: FileWindow;
  readonly budgets: Readonly<Record<RawInventoryProbeBudget, number>>;
  readonly read: FileRangeReader;
  readonly resolvePe: (
    candidate: RawInventoryCandidate,
  ) => Promise<RawInventoryCandidate | undefined>;
}

export interface RawInventoryStreams {
  readonly candidates: readonly RawInventoryCandidate[];
  readonly examinedEnd: number;
  readonly nextOffset: number | null;
  readonly stoppedBy: RawInventoryScan["stoppedBy"];
  readonly stopped: {
    readonly offset: number;
    readonly parameter: RawInventoryProbeBudget;
  } | null;
  readonly disabled: boolean;
}

class StreamPass {
  readonly #candidates: RawInventoryCandidate[] = [];
  readonly #budget: CompressedStreamBudget;
  readonly #disabled: boolean;
  readonly #source: ByteSource;
  #stopped: RawInventoryStreams["stopped"] = null;
  #cappedAt: number | null = null;
  #chunk: Buffer = Buffer.alloc(0);
  #chunkStart = 0;

  constructor(private readonly input: StreamPassInput) {
    const { budgets, window, read } = input;
    this.#budget = {
      encodedBytes: budgets.max_probe_encoded_bytes,
      decodedBytes: budgets.max_probe_decoded_bytes,
    };
    this.#disabled =
      this.#budget.encodedBytes === 0 || this.#budget.decodedBytes === 0;
    this.#source = {
      size: window.size,
      readRange: (offset, length) => {
        const at = offset - this.#chunkStart;
        return at >= 0 && at + length <= this.#chunk.length
          ? Promise.resolve(this.#chunk.subarray(at, at + length))
          : read(offset, length);
      },
    };
  }

  async run(): Promise<RawInventoryStreams> {
    const { scan, window, resolvePe } = this.input;
    let cursor = window.offset;
    for (const found of scan.candidates) {
      cursor = await this.#searchZlib(cursor, found.offset);
      if (this.#cappedAt !== null) break;
      const candidate = found.format === "pe" ? await resolvePe(found) : found;
      if (candidate === undefined) continue;
      if (this.#full(candidate.offset)) break;
      const verified = await this.#verify(candidate);
      this.#candidates.push(verified);
      if (verified.length !== null)
        cursor = Math.max(cursor, verified.offset + verified.length);
    }
    if (this.#cappedAt === null)
      await this.#searchZlib(cursor, scan.examinedEnd);
    return {
      candidates: this.#candidates,
      examinedEnd: this.#cappedAt ?? scan.examinedEnd,
      nextOffset: this.#cappedAt ?? scan.nextOffset,
      stoppedBy: this.#cappedAt === null ? scan.stoppedBy : "candidates",
      stopped: this.#stopped,
      disabled: this.#disabled,
    };
  }

  #full(offset: number): boolean {
    if (this.#candidates.length < MAX_RAW_INVENTORY_CANDIDATES) return false;
    this.#cappedAt = offset;
    return true;
  }

  async #probe(format: CompressedStreamFormat, offset: number) {
    const result = await probeCompressedStream(
      this.#source,
      { format, offset },
      this.#budget,
    );
    if (result.outcome === "encoded_budget")
      this.#stopped = { offset, parameter: "max_probe_encoded_bytes" };
    if (result.outcome === "decoded_budget")
      this.#stopped = { offset, parameter: "max_probe_decoded_bytes" };
    return result;
  }

  async #verify(
    candidate: RawInventoryCandidate,
  ): Promise<RawInventoryCandidate> {
    const { format, offset } = candidate;
    if (format !== "gzip" && format !== "zstd") return candidate;
    if (this.#disabled || this.#stopped !== null)
      return { ...candidate, probe: "not_probed" };
    const result = await this.#probe(format, offset);
    return result.outcome === "complete"
      ? {
          ...candidate,
          length: result.encodedLength,
          extent: "decoded",
          decoded_length: result.decodedLength,
        }
      : { ...candidate, probe: result.outcome };
  }

  #searching(): boolean {
    return !this.#disabled && this.#stopped === null && this.#cappedAt === null;
  }

  async #searchZlib(from: number, to: number): Promise<number> {
    const { window, read } = this.input;
    const limit = Math.min(window.offset + window.length, to + 1);
    let position = from;
    while (this.#searching() && position + 1 < limit) {
      this.#chunk = await read(
        position,
        Math.min(SEARCH_CHUNK_BYTES, limit - position),
      );
      this.#chunkStart = position;
      position = await this.#searchChunk();
    }
    return position;
  }

  #rejects(at: number): boolean {
    if (this.#budget.decodedBytes < PRECHECK_OUTPUT_BYTES) return false;
    const slice = this.#chunk.subarray(
      at,
      at + Math.min(PRECHECK_INPUT_BYTES, this.#budget.encodedBytes),
    );
    try {
      inflateSync(slice, {
        finishFlush: constants.Z_SYNC_FLUSH,
        chunkSize: PRECHECK_OUTPUT_BYTES,
        maxOutputLength: PRECHECK_OUTPUT_BYTES,
      });
      return false;
    } catch (cause: unknown) {
      if (systemCodeFromError(cause) !== "Z_DATA_ERROR") return false;
      this.#budget.encodedBytes -= slice.length;
      this.#budget.decodedBytes -= PRECHECK_OUTPUT_BYTES;
      return true;
    }
  }

  async #searchChunk(): Promise<number> {
    const chunk = this.#chunk;
    const start = this.#chunkStart;
    let position = start;
    while (position < start + chunk.length - 1 && this.#searching()) {
      const at = position - start;
      if (!isZlibHeader(chunk[at]!, chunk[at + 1]!) || this.#rejects(at)) {
        position++;
        continue;
      }
      const result = await this.#probe("zlib", position);
      if (result.outcome !== "complete") {
        position++;
        continue;
      }
      if (this.#full(position)) break;
      this.#candidates.push({
        format: "zlib",
        offset: position,
        length: result.encodedLength,
        extent: "decoded",
        decoded_length: result.decodedLength,
      });
      position += result.encodedLength;
    }
    return position;
  }
}

export const probeRawInventoryStreams = (
  input: StreamPassInput,
): Promise<RawInventoryStreams> => new StreamPass(input).run();
