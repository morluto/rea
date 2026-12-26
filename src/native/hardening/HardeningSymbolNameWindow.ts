import { observeElfStringTableWindow } from "../../domain/elfStringTable.js";
import { MAX_BINARY_HARDENING_SYMBOL_NAME_BYTES as MAX_NAME_BYTES } from "../../domain/native/binaryHardening.js";

export const STREAM_WINDOW_BYTES = 65536;

export const symbolNameReadOrder = (
  nameOffsets: readonly number[],
): Uint32Array =>
  Uint32Array.from(nameOffsets.keys()).sort(
    (left, right) => nameOffsets[left]! - nameOffsets[right]!,
  );

export class HardeningSymbolNameWindow {
  #start = 0;
  #bytes: Buffer = Buffer.alloc(0);

  readLength(remaining: number): number {
    return Math.min(Math.max(STREAM_WINDOW_BYTES, MAX_NAME_BYTES), remaining);
  }

  cachedAt(position: number, remaining: number) {
    const offset = position - this.#start;
    if (offset < 0 || offset >= this.#bytes.length) return null;
    const observed = this.#observe(offset, remaining);
    return observed.state === "truncated" &&
      observed.scanLimited &&
      observed.examinedBytes < MAX_NAME_BYTES
      ? null
      : observed;
  }

  replace(position: number, remaining: number, bytes: Buffer) {
    this.#start = position;
    this.#bytes = bytes;
    return this.#observe(0, remaining);
  }

  #observe(offset: number, remaining: number) {
    return observeElfStringTableWindow(
      this.#bytes.subarray(offset, offset + MAX_NAME_BYTES),
      remaining,
    );
  }
}
