import { z } from "zod";
import type { ParameterBudget } from "../parameterBudget.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

/** Encodings a printable-string scan can decode. */
export const FILE_STRING_ENCODINGS = ["utf-8", "utf-16le", "utf-16be"] as const;
export type FileStringEncoding = (typeof FILE_STRING_ENCODINGS)[number];

/** `min_length` bounds, counted in characters. */
export const FILE_STRING_MIN_LENGTH = {
  minimum: 1,
  maximum: 4096,
  default_value: 4,
  unit: "count",
} as const satisfies ParameterBudget;

/** Strings one inspection retains in its Evidence. */
export const MAX_FILE_STRINGS = 32_768;

/**
 * Characters of one string retained in its `value`. Longer strings keep their
 * exact offset and byte length; a later window starting inside one reads on.
 */
export const MAX_FILE_STRING_VALUE_CHARACTERS = 256;

const encodingSchema = z.enum(FILE_STRING_ENCODINGS);

/** Select printable strings inside an explicit byte window; identity remains file-wide. */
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
  offset: offsetSchema.default(0),
  length: offsetSchema.optional(),
});

const fileStringSchema = z.strictObject({
  offset: offsetSchema,
  byte_length: offsetSchema,
  encoding: encodingSchema,
  length: offsetSchema.describe("Characters in the whole string"),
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
    bytes: offsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  window: z.strictObject({ offset: offsetSchema, length: offsetSchema }),
  min_length: z
    .number()
    .int()
    .min(FILE_STRING_MIN_LENGTH.minimum)
    .max(FILE_STRING_MIN_LENGTH.maximum),
  encodings: z.array(encodingSchema),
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

/** UTF-16 units are admitted only in printable Latin-1, as strings(1) does. */
const printableUtf16Unit = (unit: number): boolean =>
  unit < 0x100 && printableCodePoint(unit);

interface Run {
  start: number;
  bytes: number;
  characters: number;
  value: string;
}

/** Where the scan stopped because the retained string count reached its cap. */
export interface FileStringOverflow {
  /** No string starting before this file offset was dropped. */
  readonly completeBefore: number;
}

/**
 * Stream printable strings from consecutive bytes of one window. Each
 * encoding lane keeps its own state across `push` calls, so a string or a
 * multi-byte sequence that spans a read boundary is decoded once. An
 * ill-formed sequence ends the current string; nothing is replaced.
 */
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
  let overflow: FileStringOverflow | undefined;
  const open = new Set<Run>();

  const begin = (start: number): Run => {
    const run = { start, bytes: 0, characters: 0, value: "" };
    open.add(run);
    return run;
  };
  const append = (run: Run, codePoint: number, bytes: number) => {
    run.bytes += bytes;
    run.characters += 1;
    if (run.characters <= MAX_FILE_STRING_VALUE_CHARACTERS)
      run.value += String.fromCodePoint(codePoint);
  };
  const close = (
    run: Run | undefined,
    encoding: FileStringEncoding,
  ): undefined => {
    if (run === undefined) return undefined;
    open.delete(run);
    if (run.characters < options.minLength || overflow !== undefined)
      return undefined;
    if (strings.length === maxStrings) {
      let completeBefore = run.start;
      for (const other of open)
        completeBefore = Math.min(completeBefore, other.start);
      overflow = { completeBefore };
      return undefined;
    }
    const end = run.start + run.bytes;
    const atStart = run.start === windowStart && windowStart > 0;
    const atEnd = end === windowEnd && windowEnd < options.fileBytes;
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
  if (options.encodings.includes("utf-8")) {
    let run: Run | undefined;
    // A pending multi-byte sequence: its first byte offset, decoded bits,
    // continuation bytes still expected and the bounds of the next one.
    let sequenceStart = 0;
    let codePoint = 0;
    let needed = 0;
    let lower = 0x80;
    let upper = 0xbf;
    const lead = (byte: number, offset: number) => {
      if (byte < 0x80) {
        if (printableCodePoint(byte)) append((run ??= begin(offset)), byte, 1);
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
    lanes.push({
      push(byte, offset) {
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
        if (printableCodePoint(codePoint))
          append((run ??= begin(sequenceStart)), codePoint, bytes);
        else run = close(run, "utf-8");
      },
      end() {
        needed = 0;
        run = close(run, "utf-8");
      },
    });
  }
  for (const encoding of ["utf-16le", "utf-16be"] as const) {
    if (!options.encodings.includes(encoding)) continue;
    for (const parity of [0, 1]) {
      let run: Run | undefined;
      let first: number | undefined;
      lanes.push({
        push(byte, offset) {
          if (offset % 2 === parity) {
            first = byte;
            return;
          }
          if (first === undefined) return;
          const unit =
            encoding === "utf-16le" ? first | (byte << 8) : (first << 8) | byte;
          first = undefined;
          if (printableUtf16Unit(unit))
            append((run ??= begin(offset - 1)), unit, 2);
          else run = close(run, encoding);
        },
        end() {
          first = undefined;
          run = close(run, encoding);
        },
      });
    }
  }

  return {
    /** True once a string beyond the cap was found; later bytes change nothing. */
    get overflowed(): boolean {
      return overflow !== undefined;
    },
    /** Scan `bytes`, which start at file offset `offset` inside the window. */
    push(bytes: Uint8Array, offset: number): void {
      for (const lane of lanes)
        for (let index = 0; index < bytes.length; index += 1)
          lane.push(bytes[index]!, offset + index);
    },
    /** Close every lane at the window end. */
    finish():
      | { readonly strings: FileString[] }
      | { readonly overflow: FileStringOverflow } {
      for (const lane of lanes) lane.end();
      if (overflow !== undefined) return { overflow };
      strings.sort(
        (a, b) =>
          a.offset - b.offset ||
          FILE_STRING_ENCODINGS.indexOf(a.encoding) -
            FILE_STRING_ENCODINGS.indexOf(b.encoding),
      );
      return { strings };
    },
  };
};
