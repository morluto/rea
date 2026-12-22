function validRange(startLine, startColumn, endLine, endColumn) {
  return (
    Number.isSafeInteger(startLine) &&
    Number.isSafeInteger(startColumn) &&
    Number.isSafeInteger(endLine) &&
    (endColumn === null ||
      endColumn === Infinity ||
      Number.isSafeInteger(endColumn))
  );
}

function pack(range, lines) {
  if (!range || typeof range !== "object" || Array.isArray(range)) return;
  const { start, end } = range;
  if (
    !validRange(start?.line, start?.column, end?.line, end?.column) ||
    Object.keys(range).length !== 2 ||
    Object.keys(start).length !== 2 ||
    Object.keys(end).length !== 2
  )
    return range;
  const offset = start.line - lines.previous;
  const span = end.line - start.line;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(span))
    return range;
  lines.previous = start.line;
  return [offset, start.column, span, end.column];
}

function unpack(range, lines) {
  if (!Array.isArray(range))
    return range && typeof range === "object" ? range : undefined;
  let [startLine, startColumn, endLine, endColumn] = range;
  if (
    range.length !== 4 ||
    !validRange(startLine, startColumn, endLine, endColumn)
  )
    return;
  if (lines) {
    startLine += lines.previous;
    endLine += startLine;
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine))
      return;
    lines.previous = startLine;
  }
  return {
    start: { line: startLine, column: startColumn },
    end: { line: endLine, column: endColumn },
  };
}

function transform([statements, functions, branches], convert) {
  for (let i = 0; i < statements.length; ++i) {
    const value = convert(statements[i]);
    if (!value) return false;
    statements[i] = value;
  }
  for (let i = 0; i < functions.length; ++i) {
    const row = functions[i];
    const decl = convert(row?.decl);
    const loc = convert(row?.loc);
    if (!decl || !loc) return false;
    functions[i] = { ...row, decl, loc };
  }
  for (let i = 0; i < branches.length; ++i) {
    const row = branches[i];
    const loc = convert(row?.loc);
    if (!loc || !Array.isArray(row.locations)) return false;
    const locations = row.locations.map(convert);
    if (locations.includes(undefined)) return false;
    branches[i] = { ...row, loc, locations };
  }
  return true;
}

export function packRanges(tables) {
  const lines = { previous: 0 };
  return transform(tables, (range) => pack(range, lines));
}

export function unpackRanges(tables, format) {
  const lines = format === "deltas" ? { previous: 0 } : undefined;
  return transform(tables, (range) => unpack(range, lines));
}
