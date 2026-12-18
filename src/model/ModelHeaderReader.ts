import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
} from "../resources/index.js";
import { truncatedInput } from "../domain/parseFailure.js";
import {
  MODEL_FORMAT,
  modelCapacityFailure,
  MODEL_HEADER_BYTES,
  rejectModel,
} from "./ModelFormat.js";
import { invariantViolation } from "../domain/internalInvariant.js";

export class ModelHeaderReader {
  position = 0;
  #end = 0;
  #guaranteedEnd = 0;
  #buffer = Buffer.alloc(0);
  #littleReader: BinaryReader | undefined;
  #bigReader: BinaryReader | undefined;
  #start = 0;
  #headerPrefixBytes = 0;
  readonly #hash = createHash("sha256");
  constructor(
    readonly file: FileHandle,
    readonly size: number,
    readonly signal?: AbortSignal,
  ) {}

  excludeSafetensorsLengthPrefix(): void {
    if (this.position !== 8)
      throw invariantViolation(
        "Safetensors header budget must follow its eight-byte length prefix",
      );
    this.#headerPrefixBytes = 8;
  }

  requireFileExtent(offset: number, length: bigint): void {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      length < 0n ||
      BigInt(offset) + length > BigInt(this.size)
    )
      rejectModel("Declared extent is outside the file");
  }

  requireFileRange(
    start: number,
    length: bigint,
    site: { readonly offset: number; readonly field: string },
  ): void {
    if (length === 0n) return;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      length > BigInt(Number.MAX_SAFE_INTEGER)
    )
      rejectModel("Declared extent is outside the file");
    if (length <= BigInt(this.size - start)) return;
    const requiredEnd = BigInt(start) + length;
    if (requiredEnd > BigInt(Number.MAX_SAFE_INTEGER))
      rejectModel("Declared extent is outside the file");
    throw truncatedInput(
      MODEL_FORMAT,
      `${site.field} needs ${String(requiredEnd)} bytes; the file holds ${String(this.size)}`,
      {
        offset: site.offset,
        field: site.field,
        extent: {
          availableBytes: Math.max(0, this.size - site.offset),
          requiredBytes: Number(requiredEnd) - site.offset,
        },
      },
    );
  }

  guarantee(bytes: number | bigint): void {
    if (typeof bytes === "number" && !Number.isSafeInteger(bytes))
      rejectModel("Invalid header field length");
    const length = BigInt(bytes);
    this.requireFileExtent(this.position, length);
    const end = this.position + Number(length);
    this.#validateEnd(end);
    this.#guaranteedEnd = Math.max(this.#guaranteedEnd, end);
  }

  #validateEnd(end: number): void {
    if (!Number.isSafeInteger(end) || end < 0 || end > this.size)
      rejectModel("Declared header extent is outside the file");
    if (end - this.#headerPrefixBytes > MODEL_HEADER_BYTES)
      throw modelCapacityFailure(
        "header-bytes",
        "Model header exceeds 100,000,000 bytes. This release has no runtime override.",
      );
  }

  binaryReader(little: boolean): BinaryReader {
    if (little) {
      this.#littleReader ??= new BinaryReader(this.#buffer, true, "model");
      return this.#littleReader;
    }
    this.#bigReader ??= new BinaryReader(this.#buffer, false, "model");
    return this.#bigReader;
  }

  async #fill(end: number): Promise<void> {
    const readEnd = Math.max(
      end,
      Math.min(this.position + 65536, this.#guaranteedEnd),
    );
    const retained = this.#buffer.subarray(this.position - this.#start);
    const next = Buffer.allocUnsafe(readEnd - this.position);
    retained.copy(next);
    let offset = retained.length;
    while (offset < next.length) {
      assertArtifactReadActive(this.signal);
      const result = await this.file.read(
        next,
        offset,
        next.length - offset,
        this.position + offset,
      );
      if (result.bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Model header ended before its admitted file extent",
          { integrityCheck: "read-coverage" },
        );
      this.#hash.update(next.subarray(offset, offset + result.bytesRead));
      offset += result.bytesRead;
    }
    this.#start = this.position;
    this.#end = readEnd;
    this.#buffer = next;
    this.#littleReader = undefined;
    this.#bigReader = undefined;
  }

  takeOffsetSync(length: number): number | undefined {
    assertArtifactReadActive(this.signal);
    const end = this.position + length;
    this.#validateEnd(end);
    if (!Number.isSafeInteger(length) || length < 0)
      rejectModel("Invalid header field length");
    if (end > this.#end) return undefined;
    const offset = this.position - this.#start;
    this.position = end;
    return offset;
  }

  async takeOffset(length: number): Promise<number> {
    const cached = this.takeOffsetSync(length);
    if (cached !== undefined) return cached;
    const end = this.position + length;
    await this.#fill(end);
    const offset = this.position - this.#start;
    this.position = end;
    return offset;
  }

  takeSync(length: number): Buffer | undefined {
    const offset = this.takeOffsetSync(length);
    if (offset === undefined) return undefined;
    return this.#buffer.subarray(offset, offset + length);
  }

  async take(length: number): Promise<Buffer> {
    const offset = await this.takeOffset(length);
    return this.#buffer.subarray(offset, offset + length);
  }

  async consume(length: number): Promise<void> {
    while (length > 0) {
      const size = Math.min(length, 65536);
      await this.take(size);
      length -= size;
    }
  }

  async finish(full: boolean): Promise<{
    header_sha256: string;
    sha256: string | null;
    bytes_read: number;
  }> {
    if (this.position !== this.#end)
      rejectModel("Parser left unconsumed header bytes");
    const header_sha256 = this.#hash.copy().digest("hex");
    if (!full)
      return { header_sha256, sha256: null, bytes_read: this.position };
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = this.position;
    while (position < this.size) {
      assertArtifactReadActive(this.signal);
      const { bytesRead } = await this.file.read(
        buffer,
        0,
        Math.min(buffer.length, this.size - position),
        position,
      );
      if (bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "Model ended before its admitted extent during full-file hashing",
          { integrityCheck: "read-coverage" },
        );
      this.#hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return {
      header_sha256,
      sha256: this.#hash.digest("hex"),
      bytes_read: position,
    };
  }
}
