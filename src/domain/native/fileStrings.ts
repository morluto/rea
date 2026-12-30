import { z } from "zod";
import type { ParameterBudget } from "../parameterBudget.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { isPrintableAsciiOrTab } from "../printableAscii.js";

export const fileOffsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const FILE_STRING_ENCODINGS = ["utf-8", "utf-16le", "utf-16be"] as const;
export type FileStringEncoding = (typeof FILE_STRING_ENCODINGS)[number];

export const FILE_STRING_MIN_LENGTH = {
  minimum: 1,
  maximum: 4096,
  default_value: 4,
  unit: "count",
} as const satisfies ParameterBudget;

export const MAX_FILE_STRINGS = 32_768;

export const MAX_FILE_STRING_VALUE_CHARACTERS = 256;

const encodingSchema = z.enum(FILE_STRING_ENCODINGS);

export const inspectFileStringsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the file",
  ),
  min_length: z
    .number()
    .int()
    .min(FILE_STRING_MIN_LENGTH.minimum)
    .max(FILE_STRING_MIN_LENGTH.maximum)
    .default(FILE_STRING_MIN_LENGTH.default_value)
    .describe("Fewest characters a reported string has"),
  encodings: z
    .array(encodingSchema)
    .min(1)
    .refine(
      (values) => new Set(values).size === values.length,
      "Encodings must not repeat.",
    )
    .default(["utf-8", "utf-16le"])
    .describe(
      "Encodings to scan. utf-16le and utf-16be are each scanned at both byte alignments.",
    ),
  offset: fileOffsetSchema.default(0),
  length: fileOffsetSchema.optional(),
});

const fileStringSchema = z.strictObject({
  offset: fileOffsetSchema,
  byte_length: fileOffsetSchema,
  encoding: encodingSchema,
  length: fileOffsetSchema.describe("Characters in the whole string"),
  value: z.string(),
  value_truncated: z
    .literal(true)
    .optional()
    .describe(
      `Present when value holds only the first ${String(MAX_FILE_STRING_VALUE_CHARACTERS)} characters`,
    ),
  window_edge: z
    .enum(["start", "end", "both"])
    .optional()
    .describe(
      "Present when the string touches a window edge that is not a file edge, so it may continue outside the window",
    ),
});
export type FileString = z.infer<typeof fileStringSchema>;

export const fileStringsSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: fileOffsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  window: z.strictObject({
    offset: fileOffsetSchema,
    length: fileOffsetSchema,
  }),
  min_length: z
    .number()
    .int()
    .min(FILE_STRING_MIN_LENGTH.minimum)
    .max(FILE_STRING_MIN_LENGTH.maximum),
  encodings: z.array(encodingSchema),
  encoding_counts: z
    .array(
      z.strictObject({
        encoding: encodingSchema,
        count: z.number().int().nonnegative(),
      }),
    )
    .describe("Strings found per selected encoding"),
  strings: z.array(fileStringSchema),
  limitations: z.array(z.string()),
});
export type FileStrings = z.infer<typeof fileStringsSchema>;

const printableCodePoint = (codePoint: number): boolean =>
  codePoint === 0x09 ||
  (codePoint >= 0x20 && codePoint <= 0x7e) ||
  (codePoint >= 0xa0 &&
    codePoint !== 0xfffe &&
    codePoint !== 0xffff &&
    codePoint <= 0x10ffff);

interface Run {
  start: number;
  bytes: number;
  characters: number;
  value: string;
  cutAtStart: boolean;
}

export interface FileStringOverflow {
  readonly completeBefore: number;
}

export const createFileStringScanner = (options: {
  readonly minLength: number;
  readonly encodings: readonly FileStringEncoding[];
  readonly window: { readonly offset: number; readonly length: number };
  readonly fileBytes: number;
  readonly maxStrings?: number;
}) => {
  const maxStrings = options.maxStrings ?? MAX_FILE_STRINGS;
  const windowStart = options.window.offset;
  const windowEnd = windowStart + options.window.length;
  const strings: FileString[] = [];
  const counts: Record<FileStringEncoding, number> = {
    "utf-8": 0,
    "utf-16le": 0,
    "utf-16be": 0,
  };
  let overflow: FileStringOverflow | undefined;
  const open = new Set<Run>();
  let lastFittingEnd = windowStart;
  let qualifyingOpenRuns = 0;

  const begin = (start: number, cutAtStart = false): Run => {
    const run = { start, bytes: 0, characters: 0, value: "", cutAtStart };
    open.add(run);
    return run;
  };
  const append = (run: Run, codePoint: number, bytes: number) => {
    run.bytes += bytes;
    run.characters += 1;
    if (run.characters === options.minLength) qualifyingOpenRuns += 1;
    if (run.characters <= MAX_FILE_STRING_VALUE_CHARACTERS)
      run.value += String.fromCodePoint(codePoint);
  };
  const retryBoundary = (start: number) => {
    let boundary = start;
    for (const other of open) boundary = Math.min(boundary, other.start);
    if (boundary > windowStart && options.encodings.length > 1) {
      strings.sort((a, b) => b.offset - a.offset);
      for (const { offset, byte_length } of strings)
        if (offset < boundary && offset + byte_length > boundary)
          boundary = offset;
    }
    return boundary > windowStart ? boundary : lastFittingEnd;
  };
  const close = (
    run: Run | undefined,
    encoding: FileStringEncoding,
    cutAtEnd = false,
  ): undefined => {
    if (run === undefined) return undefined;
    open.delete(run);
    const qualifies = run.characters >= options.minLength;
    if (qualifies) qualifyingOpenRuns -= 1;
    if (!qualifies || overflow !== undefined) return undefined;
    if (strings.length === maxStrings) {
      overflow = { completeBefore: retryBoundary(run.start) };
      return undefined;
    }
    const end = run.start + run.bytes;
    const atStart =
      (run.start === windowStart || run.cutAtStart) && windowStart > 0;
    const atEnd =
      (end === windowEnd || cutAtEnd) && windowEnd < options.fileBytes;
    counts[encoding] += 1;
    strings.push({
      offset: run.start,
      byte_length: run.bytes,
      encoding,
      length: run.characters,
      value: run.value,
      ...(run.characters > MAX_FILE_STRING_VALUE_CHARACTERS
        ? { value_truncated: true as const }
        : {}),
      ...(atStart || atEnd
        ? {
            window_edge:
              atStart && atEnd
                ? ("both" as const)
                : atStart
                  ? ("start" as const)
                  : ("end" as const),
          }
        : {}),
    });
    return undefined;
  };

  const lanes: { push(byte: number, offset: number): void; end(): void }[] = [];
  let pushUtf8Chunk: ((bytes: Uint8Array, offset: number) => void) | undefined;
  if (options.encodings.includes("utf-8")) {
    let run: Run | undefined;
    let sequenceStart = 0;
    let codePoint = 0;
    let needed = 0;
    let lower = 0x80;
    let upper = 0xbf;
    let leadingContinuations = 0;
    let atWindowStart = true;
    const lead = (byte: number, offset: number) => {
      if (
        atWindowStart &&
        byte >= 0x80 &&
        byte <= 0xbf &&
        leadingContinuations < 3
      ) {
        leadingContinuations += 1;
        return;
      }
      atWindowStart = false;
      const cut =
        leadingContinuations > 0 &&
        offset === windowStart + leadingContinuations;
      if (byte < 0x80) {
        if (printableCodePoint(byte))
          append((run ??= begin(offset, cut)), byte, 1);
        else run = close(run, "utf-8");
        return;
      }
      lower = 0x80;
      upper = 0xbf;
      if (byte >= 0xc2 && byte <= 0xdf) {
        needed = 1;
        codePoint = byte & 0x1f;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        needed = 2;
        codePoint = byte & 0x0f;
        if (byte === 0xe0) lower = 0xa0;
        if (byte === 0xed) upper = 0x9f;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        needed = 3;
        codePoint = byte & 0x07;
        if (byte === 0xf0) lower = 0x90;
        if (byte === 0xf4) upper = 0x8f;
      } else {
        run = close(run, "utf-8");
        return;
      }
      sequenceStart = offset;
    };
    const lane = {
      push(byte: number, offset: number) {
        if (needed === 0) return lead(byte, offset);
        if (byte < lower || byte > upper) {
          needed = 0;
          run = close(run, "utf-8");
          return lead(byte, offset);
        }
        lower = 0x80;
        upper = 0xbf;
        codePoint = (codePoint << 6) | (byte & 0x3f);
        needed -= 1;
        if (needed > 0) return;
        const bytes = offset - sequenceStart + 1;
        const cut =
          leadingContinuations > 0 &&
          sequenceStart === windowStart + leadingContinuations;
        if (printableCodePoint(codePoint))
          append((run ??= begin(sequenceStart, cut)), codePoint, bytes);
        else run = close(run, "utf-8");
      },
      end() {
        const split =
          needed > 0 &&
          run !== undefined &&
          sequenceStart === run.start + run.bytes;
        needed = 0;
        run = close(run, "utf-8", split);
      },
    };
    lanes.push(lane);
    if (options.encodings.length === 1) {
      pushUtf8Chunk = (bytes, offset) => {
        if (overflow !== undefined) return;
        for (let index = 0; index < bytes.length;) {
          const active = run;
          if (
            needed === 0 &&
            active !== undefined &&
            active.characters >= options.minLength &&
            isPrintableAsciiOrTab(bytes[index]!)
          ) {
            const start = index++;
            while (index < bytes.length && isPrintableAsciiOrTab(bytes[index]!))
              index += 1;
            const span = index - start;
            const visible = Math.min(
              span,
              MAX_FILE_STRING_VALUE_CHARACTERS - active.characters,
            );
            if (visible > 0)
              active.value += Buffer.from(
                bytes.buffer,
                bytes.byteOffset + start,
                visible,
              ).toString("latin1");
            active.characters += span;
            active.bytes += span;
          } else {
            lane.push(bytes[index]!, offset + index);
            index += 1;
            if (overflow !== undefined) return;
          }
          if (strings.length + qualifyingOpenRuns <= maxStrings)
            lastFittingEnd = offset + index;
        }
      };
    }
  }
  for (const encoding of ["utf-16le", "utf-16be"] as const) {
    if (!options.encodings.includes(encoding)) continue;
    const runs: [Run | undefined, Run | undefined] = [undefined, undefined];
    const pending: [number | undefined, number | undefined] = [
      undefined,
      undefined,
    ];
    const littleEndian = encoding === "utf-16le";
    const canBePrintable = (
      first: number | undefined,
      second: number | undefined,
    ) => {
      const high = littleEndian ? second : first;
      const low = littleEndian ? first : second;
      return (
        (high === undefined || high === 0) &&
        (low === undefined || printableCodePoint(low))
      );
    };
    let splitStart = false;
    lanes.push({
      push(byte, offset) {
        const starts = offset % 2 === 0 ? 0 : 1;
        const completes = starts === 0 ? 1 : 0;
        const first = pending[completes];
        pending[starts] = byte;
        if (first === undefined) {
          splitStart = canBePrintable(undefined, byte);
          return;
        }
        pending[completes] = undefined;
        if (canBePrintable(first, byte)) {
          const start = offset - 1;
          const cut = splitStart && start === windowStart + 1;
          append(
            (runs[completes] ??= begin(start, cut)),
            littleEndian ? first : byte,
            2,
          );
        } else runs[completes] = close(runs[completes], encoding);
      },
      end() {
        for (const parity of [0, 1] as const) {
          const run = runs[parity];
          const first = pending[parity];
          const split =
            first !== undefined &&
            run !== undefined &&
            run.start + run.bytes === windowEnd - 1 &&
            canBePrintable(first, undefined);
          pending[parity] = undefined;
          runs[parity] = close(run, encoding, split);
          if (overflow !== undefined) break;
        }
      },
    });
  }

  return {
    get overflowed(): boolean {
      return overflow !== undefined;
    },
    push:
      pushUtf8Chunk ??
      function push(bytes: Uint8Array, offset: number): void {
        if (overflow !== undefined) return;
        for (let index = 0; index < bytes.length; index += 1) {
          for (const lane of lanes) lane.push(bytes[index]!, offset + index);
          if (overflow !== undefined) return;
          if (strings.length + qualifyingOpenRuns <= maxStrings)
            lastFittingEnd = offset + index + 1;
        }
      },
    finish():
      | {
          readonly strings: FileString[];
          readonly counts: Readonly<Record<FileStringEncoding, number>>;
        }
      | { readonly overflow: FileStringOverflow } {
      if (overflow !== undefined) return { overflow };
      for (const lane of lanes) {
        lane.end();
        if (overflow !== undefined) return { overflow };
      }
      if (overflow !== undefined) return { overflow };
      strings.sort(
        (a, b) =>
          a.offset - b.offset ||
          FILE_STRING_ENCODINGS.indexOf(a.encoding) -
            FILE_STRING_ENCODINGS.indexOf(b.encoding),
      );
      return { strings, counts };
    },
  };
};
