export interface JsonStringSpan {
  readonly start: number;
  readonly end: number;
}

export function* jsonStringSourceSpans(
  encoded: string,
  offset: number,
  spans: Iterable<JsonStringSpan>,
): Generator<JsonStringSpan> {
  let sourceCursor = 0;
  let decodedCursor = 0;
  const sourceOffset = (boundary: number): number => {
    while (decodedCursor < boundary) {
      sourceCursor +=
        encoded[sourceCursor] === "\\"
          ? encoded[sourceCursor + 1] === "u"
            ? 6
            : 2
          : 1;
      decodedCursor++;
    }
    return offset + sourceCursor;
  };
  for (const span of spans)
    yield { start: sourceOffset(span.start), end: sourceOffset(span.end) };
}
