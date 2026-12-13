import { z } from "zod";

import type {
  FlossRun,
  FlossString,
  FlossStringClass,
  FlossStringType,
} from "../domain/floss/flossStrings.js";
import { FLOSS_STRING_TYPES } from "../domain/floss/flossStrings.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";

/**
 * The parts of FLOSS's JSON result document (`floss -j`, FLOSS 2.1 and later)
 * this tool reports. Unknown fields are ignored so newer FLOSS releases that
 * add fields keep parsing; a document without these fields is refused.
 */
const count = z.int().nonnegative();
const optionalCount = count.nullish();
const optionalText = z.string().nullish();
const optionalSeconds = z.number().nonnegative().nullish();

const staticDocument = z.object({
  string: z.string(),
  encoding: optionalText,
  offset: optionalCount,
});

const stackDocument = z.object({
  string: z.string(),
  encoding: optionalText,
  function: optionalCount,
  program_counter: optionalCount,
  offset: optionalCount,
  frame_offset: optionalCount,
});

const decodedDocument = z.object({
  string: z.string(),
  encoding: optionalText,
  address: optionalCount,
  address_type: optionalText,
  decoded_at: optionalCount,
  decoding_routine: optionalCount,
});

const resultDocument = z.object({
  metadata: z.object({
    version: z.string().min(1),
    imagebase: optionalCount,
    min_length: optionalCount,
    language: optionalText,
    runtime: z
      .object({
        total: optionalSeconds,
        static_strings: optionalSeconds,
        stack_strings: optionalSeconds,
        tight_strings: optionalSeconds,
        decoded_strings: optionalSeconds,
      })
      .nullish(),
  }),
  analysis: z.object({
    enable_static_strings: z.boolean().nullish(),
    enable_stack_strings: z.boolean().nullish(),
    enable_tight_strings: z.boolean().nullish(),
    enable_decoded_strings: z.boolean().nullish(),
  }),
  strings: z.object({
    static_strings: z.array(staticDocument).nullish(),
    stack_strings: z.array(stackDocument).nullish(),
    tight_strings: z.array(stackDocument).nullish(),
    decoded_strings: z.array(decodedDocument).nullish(),
  }),
});

/** What one FLOSS result document reports, with strings bounded overall. */
export interface FlossParsedResult {
  readonly run: FlossRun;
  readonly classes: readonly FlossStringClass[];
  readonly strings: readonly FlossString[];
  readonly totalStrings: number;
}

const text = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value === "" ? null : value;

const value = (number: number | null | undefined): number | null =>
  number ?? null;

type StaticDocument = z.infer<typeof staticDocument>;
type StackDocument = z.infer<typeof stackDocument>;
type DecodedDocument = z.infer<typeof decodedDocument>;
type ResultDocument = z.infer<typeof resultDocument>;

const staticRow = (entry: StaticDocument): FlossString => ({
  type: "static",
  string: entry.string,
  encoding: text(entry.encoding),
  offset: value(entry.offset),
  function: null,
  program_counter: null,
  address: null,
  address_type: null,
  decoded_at: null,
  decoding_routine: null,
});

const stackRow = (
  type: "stack" | "tight",
  entry: StackDocument,
): FlossString => ({
  type,
  string: entry.string,
  encoding: text(entry.encoding),
  offset: value(entry.frame_offset ?? entry.offset),
  function: value(entry.function),
  program_counter: value(entry.program_counter),
  address: null,
  address_type: null,
  decoded_at: null,
  decoding_routine: null,
});

const decodedRow = (entry: DecodedDocument): FlossString => ({
  type: "decoded",
  string: entry.string,
  encoding: text(entry.encoding),
  offset: null,
  function: null,
  program_counter: null,
  address: value(entry.address),
  address_type: text(entry.address_type),
  decoded_at: value(entry.decoded_at),
  decoding_routine: value(entry.decoding_routine),
});

interface CollectedClassStrings {
  readonly count: number;
  readonly listed: number;
}

const appendBounded = <Entry>(
  source: readonly Entry[] | null | undefined,
  room: number,
  listed: FlossString[],
  toRow: (entry: Entry) => FlossString,
): CollectedClassStrings | undefined => {
  if (source === undefined || source === null) return undefined;
  const limit = Math.min(source.length, room);
  // Construct and append one row at a time: only rows within the remaining
  // maxStrings budget are allocated, and pushing individually avoids the
  // engine's argument limit on large classes.
  for (let index = 0; index < limit; index += 1) {
    const entry = source[index];
    if (entry !== undefined) listed.push(toRow(entry));
  }
  return { count: source.length, listed: limit };
};

/**
 * Count the strings FLOSS listed for one class and append at most `room` rows,
 * or return undefined when FLOSS omitted that class's result array.
 */
const collectClassStrings = (
  document: ResultDocument,
  type: FlossStringType,
  room: number,
  listed: FlossString[],
): CollectedClassStrings | undefined => {
  const { strings } = document;
  switch (type) {
    case "static":
      return appendBounded(strings.static_strings, room, listed, staticRow);
    case "stack":
      return appendBounded(strings.stack_strings, room, listed, (entry) =>
        stackRow("stack", entry),
      );
    case "tight":
      return appendBounded(strings.tight_strings, room, listed, (entry) =>
        stackRow("tight", entry),
      );
    case "decoded":
      return appendBounded(strings.decoded_strings, room, listed, decodedRow);
  }
};

const enabled = (document: ResultDocument, type: FlossStringType): boolean =>
  document.analysis[`enable_${type}_strings`] === true;

const runtime = (
  document: ResultDocument,
  type: FlossStringType,
): number | null => value(document.metadata.runtime?.[`${type}_strings`]);

/**
 * Parse FLOSS's JSON result document. Requested classes are listed in
 * `FLOSS_STRING_TYPES` order; at most `maxStrings` strings are listed across
 * them and the rest are counted. A class FLOSS did not enable is reported as
 * not examined rather than as zero strings, and a requested class FLOSS
 * enabled without a result array refuses the document instead of reading as
 * zero strings. A class the caller did not request is not counted, so it is
 * not reported even if FLOSS ran it.
 */
export const parseFlossResult = (
  stdout: string,
  requested: readonly FlossStringType[],
  maxStrings: number,
): Result<FlossParsedResult, string> => {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch (cause) {
    return err(`FLOSS stdout is not a JSON document (${errorMessage(cause)})`);
  }
  const parsed = resultDocument.safeParse(json);
  if (!parsed.success)
    return err(
      `FLOSS stdout is not a FLOSS result document: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  const document = parsed.data;
  const listed: FlossString[] = [];
  const classes: FlossStringClass[] = [];
  let totalStrings = 0;
  for (const type of FLOSS_STRING_TYPES) {
    if (!requested.includes(type)) continue;
    const examined = enabled(document, type);
    const room = Math.max(0, Math.trunc(maxStrings) - listed.length);
    const collected = examined
      ? collectClassStrings(document, type, room, listed)
      : { count: 0, listed: 0 };
    if (collected === undefined)
      return err(
        `FLOSS stdout enables ${type} strings but has no strings.${type}_strings array`,
      );
    totalStrings += collected.count;
    classes.push({
      type,
      examined,
      count: collected.count,
      listed: collected.listed,
      runtime_seconds: runtime(document, type),
    });
  }
  const { metadata } = document;
  return ok({
    run: {
      version: metadata.version,
      imagebase: value(metadata.imagebase),
      min_length: value(metadata.min_length),
      language: text(metadata.language),
      runtime_seconds: value(metadata.runtime?.total),
    },
    classes,
    strings: listed,
    totalStrings,
  });
};
