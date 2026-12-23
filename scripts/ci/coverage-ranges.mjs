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

const rangeRadix = 100;
const fitsDigit = (value) => value >= 0 && value < rangeRadix;

const omittedRange = -1;
const firstFiniteRange = omittedRange - 1;

function positioned(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.start === "object" &&
    value.start !== null &&
    !Array.isArray(value.start) &&
    typeof value.end === "object" &&
    value.end !== null &&
    !Array.isArray(value.end)
  );
}

function omittedPosition(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  for (const key in value) {
    if (value[key] !== undefined) return false;
  }
  return true;
}

function packIncompleteRange(range) {
  if (!omittedPosition(range.start) || !omittedPosition(range.end))
    return range;
  const keys = Object.keys(range);
  return keys.length === 2 && keys[0] === "start" && keys[1] === "end"
    ? omittedRange
    : range;
}

function pack(range, lines) {
  if (!positioned(range)) return;
  const { start, end } = range;
  if (!validRange(start?.line, start?.column, end?.line, end?.column))
    return packIncompleteRange(range);
  if (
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
  return packDelta(offset, start.column, span, end.column);
}

function packDelta(offset, startColumn, span, endColumn) {
  const open = endColumn === null || endColumn === Infinity;
  if (fitsDigit(offset) && fitsDigit(startColumn) && fitsDigit(span)) {
    const digits = (span * rangeRadix + offset) * rangeRadix + startColumn;
    if (open) return digits + 1;
    if (fitsDigit(endColumn))
      return firstFiniteRange - (digits * rangeRadix + endColumn);
  }
  if (open)
    return span === 0 ? [offset, startColumn] : [offset, startColumn, span];
  return [offset, startColumn, span, endColumn];
}

function validNumericRange(range, lines) {
  return (
    lines?.numeric &&
    Number.isInteger(range) &&
    ((range >= 1 && range <= rangeRadix ** 3) ||
      (lines.finite &&
        range <= firstFiniteRange &&
        firstFiniteRange - range < rangeRadix ** 4))
  );
}

function unpack(range, lines) {
  let startLine, startColumn, endLine, endColumn;
  if (typeof range === "number") {
    if (range === omittedRange && lines?.omitted) return { start: {}, end: {} };
    if (!validNumericRange(range, lines)) return;
    let value = range - 1;
    endColumn = null;
    if (range <= firstFiniteRange) {
      const digits = firstFiniteRange - range;
      value = Math.floor(digits / rangeRadix);
      endColumn = digits % rangeRadix;
    }
    const delta = Math.floor(value / rangeRadix);
    startLine = delta % rangeRadix;
    startColumn = value % rangeRadix;
    endLine = Math.floor(delta / rangeRadix);
  } else {
    if (!Array.isArray(range)) return positioned(range) ? range : undefined;
    [startLine, startColumn, endLine, endColumn] = range;
    if (range.length !== 4) {
      if (!lines?.short || (range.length !== 2 && range.length !== 3)) return;
      if (range.length === 2) endLine = 0;
      endColumn = null;
    }
    if (!validRange(startLine, startColumn, endLine, endColumn)) return;
  }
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

function packedLocation(value) {
  return Array.isArray(value) || typeof value === "number";
}

const functionKeys = ["name", "decl", "loc", "line"];
const branchKeys = ["loc", "type", "locations", "line"];

function canOmitLine(row, loc, expectedKeys) {
  if (!packedLocation(loc) || row.line !== row.loc.start.line) return false;
  const keys = Object.keys(row);
  if (keys.length !== expectedKeys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== expectedKeys[i]) return false;
  }
  return true;
}

function validRow(row, format) {
  return (
    (format === "rows" || format === "anonymous") &&
    row.length === 3 &&
    typeof row[0] === "string" &&
    packedLocation(row[2])
  );
}

const anonymousName = (index) => `(anonymous_${index})`;

function functionRow(entry, convert, format, index) {
  const packed = Array.isArray(entry);
  const row =
    packed && format === "anonymous" && entry.length === 2
      ? [anonymousName(index), entry[0], entry[1]]
      : entry;
  if (packed && !validRow(row, format)) return;
  const decl = convert(packed ? row[1] : row?.decl);
  const loc = convert(packed ? row[2] : row?.loc);
  if (!decl || !loc) return;
  if (packed) return { name: row[0], decl, loc, line: loc.start.line };
  if (
    format === "pack" &&
    typeof row.name === "string" &&
    canOmitLine(row, loc, functionKeys)
  )
    return row.name === anonymousName(index)
      ? [decl, loc]
      : [row.name, decl, loc];
  return { ...row, decl, loc };
}

const branchPairTypes = ["if", "binary-expr", "cond-expr"];

function packBranchPair(loc, row, code, convert) {
  const [first, second] = row.locations;
  const left = convert(first);
  const right = convert(second);
  if (!left || !right) return;
  if (
    row.type === "if" &&
    right === omittedRange &&
    typeof loc === "number" &&
    loc !== omittedRange &&
    typeof left === "number" &&
    first.start.line === row.loc.start.line &&
    first.start.column === row.loc.start.column &&
    first.end.line === row.loc.end.line &&
    first.end.column === row.loc.end.column
  )
    return loc;
  return [loc, left, right, code];
}

function unpackIfBranch(row, convert) {
  if (row === omittedRange) return;
  const loc = convert(row);
  if (!loc) return;
  const first = { start: { ...loc.start }, end: { ...loc.end } };
  return {
    loc,
    type: "if",
    locations: [first, convert(omittedRange)],
    line: loc.start.line,
  };
}

function unpackBranchPair(row, convert) {
  const code = row[3];
  if (
    !Number.isInteger(code) ||
    code < 0 ||
    code >= branchPairTypes.length ||
    !packedLocation(row[0])
  )
    return;
  const loc = convert(row[0]);
  const left = convert(row[1]);
  const right = convert(row[2]);
  if (!loc || !left || !right) return;
  return {
    loc,
    type: branchPairTypes[code],
    locations: [left, right],
    line: loc.start.line,
  };
}

function branchRow(row, convert, format) {
  const packed = Array.isArray(row);
  if (packed && !validRow(row, format)) return;
  const loc = convert(packed ? row[2] : row?.loc);
  const entries = packed ? row[1] : row?.locations;
  if (!loc || !Array.isArray(entries)) return;
  if (packed) {
    for (let i = 0; i < entries.length; i++) {
      const value = convert(entries[i]);
      if (!value) return;
      entries[i] = value;
    }
    return { loc, type: row[0], locations: entries, line: loc.start.line };
  }
  const compact =
    format === "pack" &&
    typeof row.type === "string" &&
    canOmitLine(row, loc, branchKeys);
  const code =
    compact && entries.length === 2 ? branchPairTypes.indexOf(row.type) : -1;
  if (code >= 0) return packBranchPair(loc, row, code, convert);
  const locations = entries.map(convert);
  if (locations.includes(undefined)) return;
  if (compact) return [row.type, locations, loc];
  return { ...row, loc, locations };
}

function transform([statements, functions, branches], convert, format) {
  const pairs = format === "pairs" || format === "implicit-if";
  const rowFormat = pairs ? "anonymous" : format;
  for (let i = 0; i < statements.length; ++i) {
    const value = convert(statements[i]);
    if (!value) return false;
    statements[i] = value;
  }
  for (let i = 0; i < functions.length; ++i) {
    const value = functionRow(functions[i], convert, rowFormat, i);
    if (!value) return false;
    functions[i] = value;
  }
  for (let i = 0; i < branches.length; ++i) {
    const row = branches[i];
    const value =
      format === "implicit-if" && typeof row === "number"
        ? unpackIfBranch(row, convert)
        : pairs && Array.isArray(row) && row.length === 4
          ? unpackBranchPair(row, convert)
          : branchRow(row, convert, rowFormat);
    if (!value) return false;
    branches[i] = value;
  }
  return true;
}

export function packRanges(tables) {
  const lines = { previous: 0 };
  return transform(tables, (range) => pack(range, lines), "pack");
}

export function unpackRanges(tables, format) {
  const anonymous =
    format === "implicit-if" || format === "pairs" || format === "anonymous";
  const finite = anonymous || format === "finite";
  const omitted = finite || format === "omitted";
  const numeric = omitted || format === "numeric";
  const short = numeric || format === "short-ranges";
  const lines =
    format === "deltas" || format === "rows" || short
      ? { previous: 0, short, numeric, omitted, finite }
      : undefined;
  return transform(
    tables,
    (range) => unpack(range, lines),
    short && !anonymous ? "rows" : format,
  );
}
