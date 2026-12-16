import {
  allKeyed,
  keyedBy,
  uniqueKeyed,
  type Keyed,
} from "../keyedCollection.js";

/** One `Key: value` field of a core-metadata or WHEEL document. */
export interface PythonWheelHeaderField {
  /** Field name folded to lower case; names are case-insensitive. */
  readonly name: string;
  readonly value: string;
}

/** A document's fields in file order, keyed by folded name, repeats retained. */
export type PythonWheelHeaders = Keyed<PythonWheelHeaderField>;

/**
 * Read the header block of an email-style metadata document. Parsing stops at
 * the first blank line, where a METADATA description body may begin. A line
 * that starts with a space or tab continues the previous field. Lines that
 * are neither a field nor a continuation are counted, not guessed at.
 */
export const parsePythonWheelHeaders = (
  text: string,
): { fields: PythonWheelHeaders; unparsedLines: number } => {
  // Folded lines are collected and joined once, so a field with many
  // continuation lines is not copied again for each of them.
  const folded: { name: string; lines: string[] }[] = [];
  let unparsedLines = 0;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line === "") break;
    const last = folded.at(-1);
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (last === undefined) unparsedLines += 1;
      else last.lines.push(line.trim());
      continue;
    }
    const colon = line.indexOf(":");
    const name = colon === -1 ? "" : line.slice(0, colon);
    // A field name is printable ASCII without spaces (RFC 822 section 3.1.2).
    if (!/^[\x21-\x39\x3b-\x7e]+$/u.test(name)) {
      unparsedLines += 1;
      continue;
    }
    folded.push({
      name: name.toLowerCase(),
      lines: [line.slice(colon + 1).trim()],
    });
  }
  const fields = folded.map(({ name, lines }) => ({
    name,
    value: lines.join("\n").trim(),
  }));
  return { fields: keyedBy(fields, ({ name }) => name), unparsedLines };
};

/**
 * The value of a field the format allows once: null when absent or blank.
 * A repeated field has no single value, so it is also null and its name is
 * added to `repeated` for the caller to report.
 */
export const pythonWheelHeaderValue = (
  fields: PythonWheelHeaders,
  name: string,
  repeated: string[],
): string | null => {
  const selected = uniqueKeyed(fields, name);
  if (!selected.ok) {
    repeated.push(name);
    return null;
  }
  return selected.value === undefined || selected.value.value === ""
    ? null
    : selected.value.value;
};

/** Every nonempty value of a field the format allows to repeat, in file order. */
export const pythonWheelHeaderValues = (
  fields: PythonWheelHeaders,
  name: string,
): string[] =>
  allKeyed(fields, name).flatMap(({ value }) => (value === "" ? [] : [value]));

export interface PythonWheelEntryPoint {
  readonly group: string;
  readonly name: string;
  readonly value: string;
}

/**
 * Read `entry_points.txt`: `[group]` sections holding `name = value` lines.
 * `#` and `;` start a comment line. The value is the declared object
 * reference text; it is not resolved or imported.
 */
export const parsePythonWheelEntryPoints = (
  text: string,
): { entries: PythonWheelEntryPoint[]; unparsedLines: number } => {
  const entries: PythonWheelEntryPoint[] = [];
  let unparsedLines = 0;
  let group: string | undefined;
  for (const raw of text.split(/\r\n|\r|\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const name = line.endsWith("]") ? line.slice(1, -1).trim() : "";
      group = name === "" ? undefined : name;
      if (group === undefined) unparsedLines += 1;
      continue;
    }
    const equals = line.indexOf("=");
    const name = equals === -1 ? "" : line.slice(0, equals).trim();
    if (group === undefined || name === "") {
      unparsedLines += 1;
      continue;
    }
    entries.push({ group, name, value: line.slice(equals + 1).trim() });
  }
  return { entries, unparsedLines };
};

/** One RECORD row as spelled: path, `algorithm=digest`, and size. */
export interface PythonWheelRecordRow {
  readonly path: string;
  /** Lower-case algorithm name; null when the hash field is empty. */
  readonly algorithm: string | null;
  /** urlsafe-base64 digest without padding; null when the hash field is empty. */
  readonly digest: string | null;
  /** A declared count above the safe range cannot equal any admitted ZIP size. */
  readonly size: number | "out-of-range" | null;
}

const recordSize = (text: string): PythonWheelRecordRow["size"] => {
  if (!/^\d+$/u.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : "out-of-range";
};

/** Fields a RECORD row has; a row keeps no more than these while it is read. */
const RECORD_FIELDS = 3;

/**
 * Split CSV text into rows as Python's `csv.reader` does with its default
 * dialect, which is what installers read RECORD with. A quote opens a quoted
 * field only at the start of a field; elsewhere it is an ordinary character.
 * Inside a quoted field `""` is one quote. Each row yields its first three
 * fields and its field count, so a row of many fields is not retained.
 */
function* csvRows(
  text: string,
): Generator<{ readonly fields: string[]; readonly count: number }, void> {
  let fields: string[] = [];
  let count = 0;
  let field = "";
  let quoted = false;
  let fieldStarted = false;
  let rowStarted = false;
  const endField = () => {
    if (count < RECORD_FIELDS) fields.push(field);
    count += 1;
    field = "";
    fieldStarted = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else quoted = false;
      continue;
    }
    if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      if (rowStarted) {
        endField();
        yield { fields, count };
      }
      fields = [];
      count = 0;
      rowStarted = false;
      continue;
    }
    rowStarted = true;
    if (char === ",") endField();
    else if (char === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else {
      field += char;
      fieldStarted = true;
    }
  }
  if (rowStarted) {
    endField();
    yield { fields, count };
  }
}

/**
 * Read RECORD rows one at a time, so a caller accounts for each row it keeps
 * before the next is built. A row needs exactly three fields and a nonempty
 * path; a hash field that is neither empty nor `algorithm=digest` is also
 * malformed. A malformed row yields undefined.
 */
export function* pythonWheelRecordRows(
  text: string,
): Generator<PythonWheelRecordRow | undefined, void> {
  for (const { fields, count } of csvRows(text)) {
    const [path, hash, size] = fields;
    const equals = hash?.indexOf("=") ?? -1;
    if (
      count !== RECORD_FIELDS ||
      path === undefined ||
      path === "" ||
      hash === undefined ||
      size === undefined ||
      (hash !== "" && (equals <= 0 || equals === hash.length - 1))
    ) {
      yield undefined;
      continue;
    }
    yield {
      path,
      algorithm: hash === "" ? null : hash.slice(0, equals).toLowerCase(),
      // Some writers keep base64 padding; the digest text itself is unpadded.
      digest: hash === "" ? null : hash.slice(equals + 1).replace(/=+$/u, ""),
      size: recordSize(size),
    };
  }
}
