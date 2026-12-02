import { scheduler } from "node:timers/promises";

import { BinaryFormatFailure } from "../binaryContainer.js";

const YIELD_EVERY_DECODED_BYTES = 4 * 1024 * 1024;

const rejectLz4 = (message: string): never => {
  throw new BinaryFormatFailure("malformed", message);
};

/**
 * Decode a raw LZ4 block (not an LZ4 frame) into at most `capacity` bytes and
 * return the decoded bytes, which may be fewer. `assertActive` runs before
 * every sequence so a caller can cancel by throwing; decoding yields to the
 * event loop every 4 MiB of output. Throws `BinaryFormatFailure` for a block
 * that is malformed or does not fit `capacity`.
 */
export const decodeLz4BlockWithin = async (
  input: Buffer,
  capacity: number,
  assertActive?: () => void,
): Promise<Buffer> => {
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
        if (extra > remaining - total)
          rejectLz4("LZ4 length exceeds its declared output");
        total += extra;
      } while (extra === 255);
    }
    if (total > remaining) rejectLz4("LZ4 length exceeds its declared output");
    return total;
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
    input.copy(output, write, read, read + literals);
    read += literals;
    write += literals;
    if (read === input.length) break;
    const distance = byte() | (byte() << 8);
    if (distance === 0 || distance > write)
      rejectLz4("LZ4 match has an invalid backward distance");
    const match = length(token & 15, capacity - write - 4) + 4;
    let copied = Math.min(distance, match);
    output.copy(output, write, write - distance, write - distance + copied);
    // Grow the already decoded pattern; Buffer.copy alone has memmove rather than LZ4 overlap semantics.
    while (copied < match) {
      const count = Math.min(copied, match - copied);
      output.copy(output, write + copied, write, write + count);
      copied += count;
    }
    write += match;
  }
  assertActive?.();
  // Copy a short result so a retained block does not pin the whole capacity.
  return write === capacity ? output : Buffer.from(output.subarray(0, write));
};
