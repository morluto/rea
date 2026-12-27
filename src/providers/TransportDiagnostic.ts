import { constants } from "node:buffer";
import { createScanner, type ScanError, type SyntaxKind } from "jsonc-parser";
import { AnalysisProtocolError } from "../domain/analysisErrorCore.js";
import type { ExplicitValueSpan } from "../domain/explicitSensitiveValues.js";
import { jsonStringSourceSpans } from "../domain/jsonStringSourceSpans.js";

export const DIAGNOSTIC_SOURCE_BYTES = 64 * 1024;

type DecodingOverflow = (input: number, required: number) => Error;

export const diagnosticMarker = (
  secrets: readonly string[],
  preferred: string,
): string => {
  if (
    secrets.every(
      (secret) =>
        !secret.includes("[") &&
        !secret.includes("]") &&
        !preferred.includes(secret),
    )
  )
    return preferred;
  const characters = new Set<string>();
  for (const secret of secrets)
    for (const character of secret) characters.add(character);
  const graphic = /[\p{L}\p{N}\p{P}\p{S}]/u;
  for (let point = 0x241f; point <= 0x10ffff; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const character = String.fromCodePoint(point);
    if (graphic.test(character) && !characters.has(character)) return character;
  }
  throw new AnalysisProtocolError(
    "Configured credentials leave no available diagnostic redaction character.",
  );
};

const JSON_STRING_LITERAL = 10 satisfies SyntaxKind;
const JSON_EOF = 17 satisfies SyntaxKind;
const JSON_NO_ERROR = 0 satisfies ScanError;

export type DiagnosticMatches = (value: string) => Iterable<ExplicitValueSpan>;

const JSON_CHARACTER_RUN =
  /(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4}))+/gu;

function* characterRunMatches(
  encoded: string,
  offset: number,
  matches: DiagnosticMatches,
  inputCodeUnits: number,
  overflow: DecodingOverflow,
): Generator<ExplicitValueSpan> {
  for (const run of encoded.matchAll(JSON_CHARACTER_RUN)) {
    const decodingCodeUnits = run[0].length + 2;
    if (decodingCodeUnits > constants.MAX_STRING_LENGTH)
      throw overflow(inputCodeUnits, decodingCodeUnits);
    const decoded: unknown = JSON.parse('"' + run[0] + '"');
    if (typeof decoded !== "string")
      throw new TypeError("A JSON character run did not decode to a string.");
    yield* jsonStringSourceSpans(run[0], offset + run.index, matches(decoded));
  }
}

function* decodedMatches(
  text: string,
  matches: DiagnosticMatches,
  overflow: DecodingOverflow,
): Generator<ExplicitValueSpan> {
  let scannedEnd = 0;
  const scanner = createScanner(text);
  while (scanner.scan() !== JSON_EOF) {
    if (scanner.getToken() !== JSON_STRING_LITERAL) continue;
    const start = scanner.getTokenOffset();
    const end = start + scanner.getTokenLength();
    if (scannedEnd < start)
      yield* characterRunMatches(
        text.slice(scannedEnd, start),
        scannedEnd,
        matches,
        text.length,
        overflow,
      );
    if (scanner.getTokenError() === JSON_NO_ERROR)
      yield* jsonStringSourceSpans(
        text.slice(start + 1, end - 1),
        start + 1,
        matches(scanner.getTokenValue()),
      );
    else
      yield* characterRunMatches(
        text.slice(start + 1, end),
        start + 1,
        matches,
        text.length,
        overflow,
      );
    scannedEnd = end;
  }
  yield* characterRunMatches(
    text.slice(scannedEnd),
    scannedEnd,
    matches,
    text.length,
    overflow,
  );
}

function* literalMatches(
  text: string,
  matches: DiagnosticMatches,
  validDocument: boolean,
): Generator<ExplicitValueSpan> {
  if (!validDocument) {
    yield* matches(text);
    return;
  }
  const scanner = createScanner(text);
  let complete: ExplicitValueSpan | undefined;
  let ended = false;
  for (const match of matches(text)) {
    while (!ended && (complete === undefined || complete.end <= match.start)) {
      complete = undefined;
      while (scanner.scan() !== JSON_EOF) {
        if (scanner.getToken() !== JSON_STRING_LITERAL) continue;
        const start = scanner.getTokenOffset();
        complete = { start, end: start + scanner.getTokenLength() };
        break;
      }
      if (complete === undefined) ended = true;
    }
    if (
      complete === undefined ||
      match.start < complete.start ||
      match.end > complete.end
    )
      yield match;
  }
}

function* mergeMatches(
  left: Iterable<ExplicitValueSpan>,
  right: Iterable<ExplicitValueSpan>,
): Generator<ExplicitValueSpan> {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  try {
    let leftMatch = leftIterator.next();
    let rightMatch = rightIterator.next();
    while (!leftMatch.done || !rightMatch.done) {
      if (
        rightMatch.done ||
        (!leftMatch.done && leftMatch.value.start <= rightMatch.value.start)
      ) {
        if (leftMatch.done) break;
        yield leftMatch.value;
        leftMatch = leftIterator.next();
      } else {
        yield rightMatch.value;
        rightMatch = rightIterator.next();
      }
    }
  } finally {
    try {
      leftIterator.return?.();
    } finally {
      rightIterator.return?.();
    }
  }
}

export const jsonDiagnosticSpans = (
  text: string,
  matches: DiagnosticMatches,
  format: "json" | "unclassified",
  overflow: DecodingOverflow,
): Iterable<ExplicitValueSpan> => {
  let validDocument = false;
  if (format === "json") {
    try {
      JSON.parse(text);
      validDocument = true;
    } catch {}
  }
  return mergeMatches(
    literalMatches(text, matches, validDocument),
    decodedMatches(text, matches, overflow),
  );
};

export function* redactedDiagnosticParts(
  text: string,
  matches: Iterable<ExplicitValueSpan>,
  replacement: string,
): Generator<string> {
  let cursor = 0;
  let pending: ExplicitValueSpan | undefined;
  for (const match of matches) {
    if (pending !== undefined && match.start < pending.end) {
      pending = {
        start: pending.start,
        end: Math.max(pending.end, match.end),
      };
      continue;
    }
    if (pending !== undefined) {
      yield text.slice(cursor, pending.start);
      yield replacement;
      cursor = pending.end;
    }
    pending = match;
  }
  if (pending !== undefined) {
    yield text.slice(cursor, pending.start);
    yield replacement;
    cursor = pending.end;
  }
  yield text.slice(cursor);
}
