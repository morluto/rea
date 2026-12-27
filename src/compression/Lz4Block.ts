import { scheduler } from "node:timers/promises";
import { assertArtifactReadActive } from "../resources/index.js";
import {
  BinaryResourceFailure,
  rejectMalformedBinary as rejectLz4,
} from "../domain/binaryContainer.js";

const SHORT_COPY_BYTES = 64;

export const decodeLz4Block = async (
  input: Buffer,
  expected: number,
  maximumBytes: number,
  signal?: AbortSignal,
  { prefix = false }: { readonly prefix?: boolean } = {},
): Promise<Buffer> => {
  if (
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    expected > maximumBytes
  )
    throw new BinaryResourceFailure(
      "structure",
      maximumBytes,
      "LZ4 decoded length exceeds the object budget",
    );
  assertArtifactReadActive(signal);
  const output = Buffer.alloc(expected);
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
    if (write - checkpoint >= 4 * 1024 * 1024) {
      await scheduler.yield();
      checkpoint = write;
    }
    assertArtifactReadActive(signal);
    const token = byte();
    const literals = length(token >>> 4, expected - write);
    if (literals > input.length - read)
      rejectLz4("LZ4 literals exceed their encoded input");
    transfer(input, read, literals);
    read += literals;
    write += literals;
    if (read === input.length || (prefix && write === expected)) break;
    const distance = byte() | (byte() << 8);
    if (distance === 0 || distance > write)
      rejectLz4("LZ4 match has an invalid backward distance");
    const match = prefix
      ? Math.min(length(token & 15, expected) + 4, expected - write)
      : length(token & 15, expected - write - 4) + 4;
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
    if (prefix && write === expected) break;
  }
  if (write !== expected)
    rejectLz4("LZ4 decoded length disagrees with its declaration");
  assertArtifactReadActive(signal);
  return output;
};
