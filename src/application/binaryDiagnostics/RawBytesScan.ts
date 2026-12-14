import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { RawBytesBudget } from "./RawBytesBudget.js";
import type { FileHandle } from "node:fs/promises";
import type { z } from "zod";
import {
  bytePatternByteLength,
  decodeBytePattern,
} from "../../domain/native/bytePattern.js";
import {
  HEX_DUMP_LINE_BYTES,
  formatHexDump,
  hexDumpCodeUnits,
  type searchRawBytesInputSchema,
} from "../../domain/native/rawBytes.js";
import type { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { assertArtifactReadActive } from "../../resources/index.js";

/** Bytes read from the file per physical scan step; matches may straddle two steps. */
export const RAW_BYTES_SCAN_CHUNK_BYTES = 65_536;

/** Facts about the admitted file that one operation reads from. */
export interface AdmittedFile {
  readonly file: FileHandle;
  readonly work: RawBytesBudget;
  readonly size: number;
  readonly signal: AbortSignal | undefined;
  readonly invalid: (field: string, message: string) => AnalysisInputError;
  /** Fill exactly `length` bytes at `position`; a premature EOF means the file changed. */
  readonly readExactly: (
    buffer: Buffer,
    bufferOffset: number,
    length: number,
    position: number,
  ) => Promise<void>;
}

export interface PatternScan {
  readonly offsets: readonly number[];
  readonly patternBytes: number;
  /** First unreturned match, when the page limit stopped the scan. */
  readonly nextOffset: number | null;
}

/** Stream exact KMP or masked Shift-And state across physical reads. */
export const scanForPattern = async (
  admitted: AdmittedFile,
  input: z.infer<typeof searchRawBytesInputSchema>,
  onMatch?: (offset: number, patternBytes: number) => void,
): Promise<PatternScan> => {
  const length = bytePatternByteLength(input.pattern);
  if (length > admitted.size - input.start_offset)
    return { offsets: [], patternBytes: length, nextOffset: null };
  const chunkBytes = Math.min(
    RAW_BYTES_SCAN_CHUNK_BYTES,
    admitted.size - input.start_offset,
  );
  const mark = admitted.work.used;
  try {
    admitted.work.buffer(length);
    admitted.work.buffer(length);
    admitted.work.buffer(chunkBytes);
    const { value, mask } = decodeBytePattern(input);
    const exact = mask.every((selected) => selected === 0xff);
    const words = Math.ceil(length / 32);
    // A Float64 prefix table preserves every admitted byte index.
    admitted.work.buffer(exact ? length * 8 : words * 4 * 17);
    const prefix = exact ? new Float64Array(length) : undefined;
    const planes = exact ? undefined : new Uint32Array(words * 16);
    const active = exact ? undefined : new Uint32Array(words);
    const buffer = Buffer.alloc(chunkBytes);
    let untilYield = 16_384;
    const cooperate = async () => {
      await yieldToEventLoop();
      assertArtifactReadActive(admitted.signal);
      untilYield = 16_384;
    };
    assertArtifactReadActive(admitted.signal);
    if (prefix !== undefined) {
      let matched = 0;
      for (let index = 1; index < length; index += 1) {
        while (matched > 0 && value[index] !== value[matched]) {
          matched = prefix[matched - 1]!;
          if (--untilYield === 0) await cooperate();
        }
        if (value[index] === value[matched]) matched += 1;
        prefix[index] = matched;
        if (--untilYield === 0) await cooperate();
      }
    } else {
      for (let index = 0; index < length; index += 1) {
        for (let bit = 0; bit < 8; bit += 1) {
          const bitMask = 1 << bit;
          if ((mask[index]! & bitMask) !== 0) {
            const plane = bit * 2 + ((value[index]! & bitMask) === 0 ? 0 : 1);
            const at = plane * words + (index >>> 5);
            planes![at] = planes![at]! | (1 << (index & 31));
          }
          if (--untilYield === 0) await cooperate();
        }
      }
    }
    const offsets: number[] = [];
    let matched = 0;
    let position = input.start_offset;
    while (position < admitted.size) {
      assertArtifactReadActive(admitted.signal);
      const wanted = Math.min(chunkBytes, admitted.size - position);
      await admitted.readExactly(buffer, 0, wanted, position);
      for (let index = 0; index < wanted; index += 1) {
        if (--untilYield === 0) await cooperate();
        const byte = buffer[index]!;
        let found = false;
        if (prefix !== undefined) {
          while (matched > 0 && byte !== value[matched]) {
            matched = prefix[matched - 1]!;
            if (--untilYield === 0) await cooperate();
          }
          if (byte === value[matched]) matched += 1;
          if (matched === length) {
            found = true;
            matched = prefix[matched - 1]!;
          }
        } else {
          let carry = 1;
          for (let word = 0; word < words; word += 1) {
            const previous = active![word]!;
            let allowed = 0xffffffff;
            for (let bit = 0; bit < 8; bit += 1) {
              const incompatible =
                bit * 2 + ((byte & (1 << bit)) === 0 ? 1 : 0);
              allowed &= ~planes![incompatible * words + word]!;
            }
            active![word] = ((previous << 1) | carry) & allowed;
            carry = previous >>> 31;
            if (--untilYield === 0) await cooperate();
          }
          found = (active![words - 1]! & (1 << ((length - 1) & 31))) !== 0;
        }
        if (!found) continue;
        const offset = position + index - length + 1;
        if (offsets.length === input.max_matches)
          return { offsets, patternBytes: length, nextOffset: offset };
        offsets.push(offset);
        onMatch?.(offset, length);
      }
      position += wanted;
    }
    return { offsets, patternBytes: length, nextOffset: null };
  } finally {
    admitted.work.restore(mark);
  }
};

/** Hex-dump the aligned lines covering a match plus `contextLines` on each side. */
export const matchContext = async (
  admitted: AdmittedFile,
  offset: number,
  patternBytes: number,
  contextLines: number,
): Promise<string> => {
  const line = HEX_DUMP_LINE_BYTES;
  const start = Math.max(
    0,
    Math.floor(offset / line) * line - contextLines * line,
  );
  const end = Math.min(
    admitted.size,
    (Math.floor((offset + patternBytes - 1) / line) + 1 + contextLines) * line,
  );
  const mark = admitted.work.used;
  const units = hexDumpCodeUnits(end - start, start);
  const temporary =
    admitted.work.buffer(end - start) + admitted.work.text(units);
  admitted.work.text(units);
  try {
    const bytes = Buffer.alloc(end - start);
    await admitted.readExactly(bytes, 0, bytes.length, start);
    const result = formatHexDump(bytes, start);
    admitted.work.refund(temporary);
    return result;
  } catch (cause) {
    admitted.work.restore(mark);
    throw cause;
  }
};
