export interface WebSourcePosition {
  readonly line: number;
  readonly column: number;
}

export type WebSourcePositionResolution =
  | { readonly offset: number }
  | { readonly field: "line" | "column"; readonly maximum: number };

export const resolveWebSourcePosition = (
  text: string,
  position: WebSourcePosition,
): WebSourcePositionResolution | undefined => {
  if (
    !Number.isSafeInteger(position.line) ||
    position.line < 1 ||
    !Number.isSafeInteger(position.column) ||
    position.column < 0
  )
    return undefined;
  let line = 1;
  let start = 0;
  const lineEnding = /\r\n?|[\n\u2028\u2029]/gu;
  while (lineEnding.test(text)) {
    const next = lineEnding.lastIndex;
    if (line === position.line) {
      const crlf =
        text.charCodeAt(next - 1) === 0x0a &&
        text.charCodeAt(next - 2) === 0x0d;
      return column(start, next - (crlf ? 2 : 1), position);
    }
    line += 1;
    start = next;
  }
  return line === position.line
    ? column(start, text.length, position)
    : { field: "line", maximum: line };
};

const column = (
  start: number,
  end: number,
  position: WebSourcePosition,
): WebSourcePositionResolution =>
  position.column <= end - start
    ? { offset: start + position.column }
    : { field: "column", maximum: end - start };

export const webSourceOffset = (
  text: string,
  position: WebSourcePosition,
): number | undefined => {
  const resolved = resolveWebSourcePosition(text, position);
  return resolved !== undefined && "offset" in resolved
    ? resolved.offset
    : undefined;
};
