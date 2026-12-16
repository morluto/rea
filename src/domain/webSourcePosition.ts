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
  for (const boundary of text.matchAll(/\r\n?|\n|\u2028|\u2029/gu)) {
    if (line === position.line) return column(start, boundary.index, position);
    line += 1;
    start = boundary.index + boundary[0].length;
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
