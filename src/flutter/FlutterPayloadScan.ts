import { Buffer } from "node:buffer";

import { bufferView } from "../domain/binaryContainer.js";

export const DART_SNAPSHOT_MAGIC = Uint8Array.from([0xf5, 0xf5, 0xdc, 0xdc]);
const DART_SNAPSHOT_MAGIC_BUFFER = Buffer.from(DART_SNAPSHOT_MAGIC);
export const SNAPSHOT_HASH_OFFSET = 20;
export const SNAPSHOT_HASH_LENGTH = 32;
const SNAPSHOT_RECORD_BYTES = SNAPSHOT_HASH_OFFSET + SNAPSHOT_HASH_LENGTH;
const SNAPSHOT_HASH_PATTERN = /^[0-9a-f]{32}$/u;

export const readDartSnapshotHash = (
  bytes: Uint8Array,
  snapshotOffset: number,
): string | null => {
  const start = snapshotOffset + SNAPSHOT_HASH_OFFSET;
  const candidate = bufferView(bytes).toString(
    "latin1",
    start,
    start + SNAPSHOT_HASH_LENGTH,
  );
  return SNAPSHOT_HASH_PATTERN.test(candidate) ? candidate : null;
};

export interface SnapshotHashScan {
  readonly sources: number;
  readonly capped: boolean;
  readonly candidates: readonly string[];
}

export class SnapshotHashScanner {
  constructor(private readonly maximumCandidates = 64) {}

  #sources = 0;
  #capped = false;
  private readonly candidates: string[] = [];
  private readonly candidateSet = new Set<string>();
  #buffer: Buffer = Buffer.alloc(0);

  #recordCandidate(candidate: string | null): void {
    if (candidate === null) return;
    if (!this.candidateSet.has(candidate)) {
      if (this.candidates.length === this.maximumCandidates)
        this.#capped = true;
      else {
        this.candidateSet.add(candidate);
        this.candidates.push(candidate);
      }
    }
    this.#sources += 1;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    const chunkBuf = bufferView(chunk);
    let scanBytes = chunkBuf;
    let scanStart = 0;
    if (this.#buffer.length > 0 && chunkBuf.length < SNAPSHOT_RECORD_BYTES) {
      scanBytes = Buffer.concat(
        [this.#buffer, chunkBuf],
        this.#buffer.length + chunkBuf.length,
      );
    } else if (this.#buffer.length > 0) {
      const seamTail = SNAPSHOT_RECORD_BYTES - 1;
      const seam = Buffer.allocUnsafe(this.#buffer.length + seamTail);
      this.#buffer.copy(seam, 0);
      chunkBuf.copy(seam, this.#buffer.length, 0, seamTail);
      let offset = 0;
      while (offset < this.#buffer.length) {
        const magic = seam.indexOf(DART_SNAPSHOT_MAGIC_BUFFER, offset);
        if (magic === -1 || magic >= this.#buffer.length) break;
        this.#recordCandidate(readDartSnapshotHash(seam, magic));
        offset = magic + DART_SNAPSHOT_MAGIC.length;
      }
      if (offset > this.#buffer.length)
        scanStart = offset - this.#buffer.length;
    }

    let offset = scanStart;
    let pendingMagic: number | null = null;
    for (;;) {
      const magic = scanBytes.indexOf(DART_SNAPSHOT_MAGIC_BUFFER, offset);
      if (magic === -1) break;
      if (magic + SNAPSHOT_RECORD_BYTES > scanBytes.length) {
        pendingMagic = magic;
        break;
      }
      this.#recordCandidate(readDartSnapshotHash(scanBytes, magic));
      offset = magic + DART_SNAPSHOT_MAGIC.length;
    }
    const keepFrom =
      pendingMagic ??
      Math.max(scanStart, scanBytes.length - (DART_SNAPSHOT_MAGIC.length - 1));
    this.#buffer = Buffer.from(scanBytes.subarray(keepFrom));
  }

  result(): SnapshotHashScan {
    return {
      sources: this.#sources,
      candidates: [...this.candidates],
      capped: this.#capped,
    };
  }
}

export interface LabeledStringScan {
  readonly dartVersion: string | null;
  readonly dartVersionCapped: boolean;
  readonly toolchainLines: readonly string[];
  readonly toolchainCapped: boolean;
}

const DART_VERSION_PATTERN = /^Dart VM version:[^\x00\n]{0,200}$/u;
const DART_EMBEDDED_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)? \((?:stable|beta|dev|main)\) \([^)\x00\n]{1,80}\)(?: on "[a-z0-9._-]+")?$/u;
const TOOLCHAIN_PATTERN =
  /^(?:Android \([^)\x00\n]{0,80}\) clang version [^\x00\n]{0,500}|based on LLVM \d[^\x00\n]{0,80})$/u;
const MAX_TOOLCHAIN_LINES = 4;
const CARRY_BYTES = 640;

export class LabeledStringScanner {
  #dartVersion: string | null = null;
  #dartVersionCapped = false;
  private readonly toolchainLines: string[] = [];
  readonly #carry = Buffer.allocUnsafe(CARRY_BYTES);
  #carryLength = 0;
  private overflowed = false;
  #ended = false;
  #toolchainCapped = false;

  push(chunk: Uint8Array): void {
    const length = chunk.length;
    for (let i = 0; i < length; i += 1) {
      const byte = chunk[i]!;
      if (byte >= 0x20 && byte < 0x7f) {
        if (this.#carryLength < CARRY_BYTES)
          this.#carry[this.#carryLength++] = byte;
        else this.overflowed = true;
      } else if (this.#carryLength > 0) {
        this.#flushCarry();
      }
    }
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.#carryLength > 0) this.#flushCarry();
  }

  #flushCarry(): void {
    const len = this.#carryLength;
    const first = this.#carry[0]!;
    this.#carryLength = 0;
    if (
      first === 0x44 ||
      first === 0x41 ||
      first === 0x62 ||
      (first >= 0x30 && first <= 0x39)
    ) {
      this.#consider(this.#carry.toString("latin1", 0, len));
    }
    this.overflowed = false;
  }

  #recordDartVersion(text: string, accepted: boolean): void {
    if (!accepted) {
      this.#dartVersionCapped = true;
      return;
    }
    if (this.#dartVersion === null) this.#dartVersion = text;
    else if (this.#dartVersion !== text) this.#dartVersionCapped = true;
  }

  #consider(text: string): void {
    if (text.startsWith("Dart VM version:")) {
      this.#recordDartVersion(
        text,
        !this.overflowed && DART_VERSION_PATTERN.test(text),
      );
      return;
    }
    if (DART_EMBEDDED_VERSION_PATTERN.test(text)) {
      this.#recordDartVersion(text, !this.overflowed);
      return;
    }
    if (!text.startsWith("Android (") && !text.startsWith("based on LLVM "))
      return;
    if (this.overflowed || !TOOLCHAIN_PATTERN.test(text)) {
      this.#toolchainCapped = true;
      return;
    }
    const line = text;
    if (this.toolchainLines.includes(line)) return;
    if (this.toolchainLines.length < MAX_TOOLCHAIN_LINES)
      this.toolchainLines.push(line);
    else this.#toolchainCapped = true;
  }

  result(): LabeledStringScan {
    if (!this.#ended) this.end();
    return {
      dartVersion: this.#dartVersion,
      dartVersionCapped: this.#dartVersionCapped,
      toolchainLines: [...this.toolchainLines],
      toolchainCapped: this.#toolchainCapped,
    };
  }
}
