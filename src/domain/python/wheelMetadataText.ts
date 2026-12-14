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
  const fields: { name: string; value: string }[] = [];
  let unparsedLines = 0;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line === "") break;
    const last = fields.at(-1);
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (last === undefined) unparsedLines += 1;
      else last.value = `${last.value}\n${line.trim()}`.trim();
      continue;
    }
    const colon = line.indexOf(":");
    const name = colon === -1 ? "" : line.slice(0, colon);
    // A field name is printable ASCII without spaces (RFC 822 section 3.1.2).
    if (!/^[\x21-\x39\x3b-\x7e]+$/u.test(name)) {
      unparsedLines += 1;
      continue;
    }
    fields.push({
      name: name.toLowerCase(),
      value: line.slice(colon + 1).trim(),
    });
  }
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
  /** Declared byte size; null when the size field is empty or not a count. */
  readonly size: number | null;
}

/** Split CSV text into rows of fields, honoring quoted fields and `""`. */
const csvRows = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  const endRow = () => {
    if (started || row.length > 0) rows.push([...row, field]);
    row = [];
    field = "";
    started = false;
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
    if (char === '"') {
      quoted = true;
      started = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
      started = true;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      endRow();
    } else {
      field += char;
      started = true;
    }
  }
  endRow();
  return rows;
};

/**
 * Read RECORD rows. A row needs exactly three fields and a nonempty path;
 * other rows are counted as malformed and omitted. A hash field that is
 * neither empty nor `algorithm=digest` is also malformed.
 */
export const parsePythonWheelRecord = (
  text: string,
): { rows: PythonWheelRecordRow[]; malformedRows: number } => {
  const rows: PythonWheelRecordRow[] = [];
  let malformedRows = 0;
  for (const fields of csvRows(text)) {
    const [path, hash, size] = fields;
    const equals = hash?.indexOf("=") ?? -1;
    if (
      fields.length !== 3 ||
      path === undefined ||
      path === "" ||
      hash === undefined ||
      size === undefined ||
      (hash !== "" && (equals <= 0 || equals === hash.length - 1))
    ) {
      malformedRows += 1;
      continue;
    }
    rows.push({
      path,
      algorithm: hash === "" ? null : hash.slice(0, equals).toLowerCase(),
      // Some writers keep base64 padding; the digest text itself is unpadded.
      digest: hash === "" ? null : hash.slice(equals + 1).replace(/=+$/u, ""),
      size: /^\d{1,15}$/u.test(size) ? Number(size) : null,
    });
  }
  return { rows, malformedRows };
};
