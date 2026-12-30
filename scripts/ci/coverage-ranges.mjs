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

function hasTwoKeys(value) {
  let count = 0;
  let lastKey;
  for (const key in value) {
    if (++count > 2) return Object.keys(value).length === 2;
    lastKey = key;
  }
  return count === 2 && Object.hasOwn(value, lastKey);
}

function plainRange(range) {
  return hasTwoKeys(range) && hasTwoKeys(range.start) && hasTwoKeys(range.end);
}

function pack(range, lines) {
  if (!range || typeof range !== "object" || Array.isArray(range)) return;
  const { start, end } = range;
  if (!validRange(start?.line, start?.column, end?.line, end?.column))
    return packIncompleteRange(range);
  if (!plainRange(range)) return range;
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

function validNumericRange(range) {
  return (
    Number.isInteger(range) &&
    ((range >= 1 && range <= rangeRadix ** 3) ||
      (range <= firstFiniteRange && firstFiniteRange - range < rangeRadix ** 4))
  );
}

function unpack(range, lines) {
  let startLine, startColumn, endLine, endColumn;
  if (typeof range === "number") {
    if (range === omittedRange) return { start: {}, end: {} };
    if (!validNumericRange(range)) return;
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
    if (!Array.isArray(range))
      return range && typeof range === "object" ? range : undefined;
    [startLine, startColumn, endLine, endColumn] = range;
    if (range.length !== 4) {
      if (range.length !== 2 && range.length !== 3) return;
      if (range.length === 2) endLine = 0;
      endColumn = null;
    }
    if (!validRange(startLine, startColumn, endLine, endColumn)) return;
  }
  startLine += lines.previous;
  endLine += startLine;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine))
    return;
  lines.previous = startLine;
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

function canOmitLine(row, expectedKeys) {
  if (row.line !== row.loc.start.line) return false;
  let count = 0;
  for (const key in row) {
    if (count === expectedKeys.length) return Object.keys(row).length === count;
    if (key !== expectedKeys[count]) return false;
    count++;
  }
  return (
    count === expectedKeys.length && Object.hasOwn(row, expectedKeys[count - 1])
  );
}

function validRow(row) {
  return (
    row.length === 3 && typeof row[0] === "string" && packedLocation(row[2])
  );
}

const formatAnonymousName = (index) => `(anonymous_${index})`;
const commonAnonymousNames = Array.from({ length: 64 }, (_, index) =>
  formatAnonymousName(index),
);
const anonymousName = (index) =>
  index < commonAnonymousNames.length
    ? commonAnonymousNames[index]
    : formatAnonymousName(index);

function unpackFunctionRow(row, convert, index) {
  const anonymous = row.length === 2;
  if (anonymous) {
    if (!packedLocation(row[1])) return;
  } else if (!validRow(row)) return;
  const offset = anonymous ? 0 : 1;
  const decl = convert(row[offset]);
  const loc = convert(row[offset + 1]);
  if (!decl || !loc) return;
  return {
    name: anonymous ? anonymousName(index) : row[0],
    decl,
    loc,
    line: loc.start.line,
  };
}

function functionRow(row, convert, packing, index) {
  if (Array.isArray(row)) return unpackFunctionRow(row, convert, index);
  const decl = convert(row?.decl);
  const loc = convert(row?.loc);
  if (!decl || !loc) return;
  if (
    packing &&
    typeof row.name === "string" &&
    packedLocation(loc) &&
    canOmitLine(row, functionKeys)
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

function copyRange(start, end) {
  return {
    start: { line: start.line, column: start.column },
    end: { line: end.line, column: end.column },
  };
}

function unpackIfBranch(row, convert) {
  if (row === omittedRange) return;
  const loc = convert(row);
  if (!loc) return;
  const first = copyRange(loc.start, loc.end);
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

function spansOperands(row) {
  const { loc, locations } = row;
  if (!Array.isArray(locations) || locations.length < 2 || Array.isArray(loc))
    return false;
  const start = locations[0]?.start;
  const end = locations.at(-1)?.end;
  return (
    validRange(start?.line, start?.column, end?.line, end?.column) &&
    loc?.start?.line === start.line &&
    loc.start.column === start.column &&
    loc.end?.line === end.line &&
    loc.end.column === end.column &&
    plainRange(loc) &&
    canOmitLine(row, branchKeys)
  );
}

function convertLocations(entries, convert) {
  for (let i = 0; i < entries.length; i++) {
    const value = convert(entries[i]);
    if (!value) return false;
    entries[i] = value;
  }
  return true;
}

function unpackBinaryBranch(row, convert) {
  const entries = row.length === 2 ? row : row[0];
  if (row.length === 1 && (!Array.isArray(entries) || entries.length < 3))
    return;
  if (!convertLocations(entries, convert)) return;
  const start = entries[0].start;
  const end = entries.at(-1).end;
  if (!validRange(start?.line, start?.column, end?.line, end?.column)) return;
  return {
    loc: copyRange(start, end),
    type: "binary-expr",
    locations: entries,
    line: start.line,
  };
}

function unpackBranchRow(row, convert) {
  if (typeof row === "number") return unpackIfBranch(row, convert);
  if (row.length === 1 || row.length === 2)
    return unpackBinaryBranch(row, convert);
  if (row.length === 4) return unpackBranchPair(row, convert);
  if (!validRow(row)) return;
  const [type, locations, range] = row;
  const loc = convert(range);
  if (
    !loc ||
    !Array.isArray(locations) ||
    !convertLocations(locations, convert)
  )
    return;
  return { loc, type, locations, line: loc.start.line };
}

function branchRow(row, convert, packing) {
  if (packedLocation(row)) return unpackBranchRow(row, convert);
  if (packing && row?.type === "binary-expr" && spansOperands(row)) {
    const locations = row.locations.slice();
    if (!convertLocations(locations, convert)) return;
    return locations.length === 2 ? locations : [locations];
  }
  const loc = convert(row?.loc);
  const entries = row?.locations;
  if (!loc || !Array.isArray(entries)) return;
  const compact =
    packing &&
    typeof row.type === "string" &&
    packedLocation(loc) &&
    canOmitLine(row, branchKeys);
  const code =
    compact && entries.length === 2 ? branchPairTypes.indexOf(row.type) : -1;
  if (code >= 0) return packBranchPair(loc, row, code, convert);
  const locations = entries.map(convert);
  if (locations.includes(undefined)) return;
  if (compact) return [row.type, locations, loc];
  return { ...row, loc, locations };
}

function transform([statements, functions, branches], convert, packing) {
  if (!convertLocations(statements, convert)) return false;
  for (let i = 0; i < functions.length; ++i) {
    const value = functionRow(functions[i], convert, packing, i);
    if (!value) return false;
    functions[i] = value;
  }
  for (let i = 0; i < branches.length; ++i) {
    const value = branchRow(branches[i], convert, packing);
    if (!value) return false;
    branches[i] = value;
  }
  return true;
}

export function hasDenseIds(keys) {
  const lastIndex = keys.length - 1;
  return lastIndex < 0 || keys[lastIndex] === String(lastIndex);
}

export function packRanges(tables) {
  const lines = { previous: 0 };
  return transform(tables, (range) => pack(range, lines), true);
}

export function unpackRanges(tables) {
  const lines = { previous: 0 };
  return transform(tables, (range) => unpack(range, lines), false);
}
