import { scheduler } from "node:timers/promises";

import { rejectMalformedBinary as rejectLz4 } from "../binaryContainer.js";

const YIELD_EVERY_DECODED_BYTES = 4 * 1024 * 1024;
const SHORT_COPY_BYTES = 64;

export const decodeLz4BlockWithin = async (
  input: Buffer,
  capacity: number,
  assertActive?: () => void,
  prefix = false,
): Promise<Buffer> => {
  assertActive?.();
  const output = Buffer.alloc(capacity);
  let read = 0,
    write = 0,
    checkpoint = 0;
  const byte = (): number => {
    if (read >= input.length) return rejectLz4("Truncated LZ4 block");
    return input[read++]!;
  };
  const length = (nibble: number, remaining: number): number => {
    let total = nibble;
    if (nibble === 15) {
      let extra: number;
      do {
        extra = byte();
        if (!prefix && extra > remaining - total)
          rejectLz4("LZ4 length exceeds its declared output");
        total += extra;
      } while (extra === 255);
    }
    if (total <= remaining) return total;
    return prefix
      ? remaining
      : rejectLz4("LZ4 length exceeds its declared output");
  };
  const transfer = (source: Buffer, from: number, count: number): void => {
    if (count > SHORT_COPY_BYTES) {
      source.copy(output, write, from, from + count);
      return;
    }
    for (let index = 0; index < count; index += 1)
      output[write + index] = source[from + index]!;
  };
  while (read < input.length) {
    if (write - checkpoint >= YIELD_EVERY_DECODED_BYTES) {
      await scheduler.yield();
      checkpoint = write;
    }
    assertActive?.();
    const token = byte();
    const literals = length(token >>> 4, capacity - write);
    if (literals > input.length - read)
      rejectLz4("LZ4 literals exceed their encoded input");
    transfer(input, read, literals);
    read += literals;
    write += literals;
    if (read === input.length || (prefix && write === capacity)) break;
    const distance = byte() | (byte() << 8);
    if (distance === 0 || distance > write)
      rejectLz4("LZ4 match has an invalid backward distance");
    const match = prefix
      ? Math.min(length(token & 15, capacity) + 4, capacity - write)
      : length(token & 15, capacity - write - 4) + 4;
    if (match <= SHORT_COPY_BYTES || distance >= match)
      transfer(output, write - distance, match);
    else {
      let copied = distance;
      output.copy(output, write, write - distance, write);
      while (copied < match) {
        const count = Math.min(copied, match - copied);
        output.copy(output, write + copied, write, write + count);
        copied += count;
      }
    }
    write += match;
    if (prefix && write === capacity) break;
  }
  assertActive?.();
  return write === capacity ? output : Buffer.from(output.subarray(0, write));
};
