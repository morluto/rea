import {
  allKeyed,
  keyedBy,
  uniqueKeyed,
  type Keyed,
} from "../keyedCollection.js";

export interface PythonWheelHeaderField {
  readonly name: string;
  readonly value: string;
}

export type PythonWheelHeaders = Keyed<PythonWheelHeaderField>;

export const parsePythonWheelHeaders = (
  text: string,
): { fields: PythonWheelHeaders; unparsedLines: number } => {
  const folded: { name: string; lines: string[] }[] = [];
  let currentLines: string[] | undefined;
  let unparsedLines = 0;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (line === "") break;
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (currentLines === undefined) unparsedLines += 1;
      else currentLines.push(line);
      continue;
    }
    const colon = line.indexOf(":");
    const name = colon === -1 ? "" : line.slice(0, colon);
    // A field name is printable ASCII without spaces (RFC 822 section 3.1.2).
    if (!/^[\x21-\x39\x3b-\x7e]+$/u.test(name)) {
      currentLines = undefined;
      unparsedLines += 1;
      continue;
    }
    currentLines = [line.slice(colon + 1)];
    folded.push({ name: name.toLowerCase(), lines: currentLines });
  }
  const fields = folded.map(({ name, lines }) => ({
    name,
    value:
      name === "license-file"
        ? lines.join("").replace(/^[ \t]+/u, "")
        : lines
            .map((line) => line.trim())
            .join("\n")
            .trim(),
  }));
  return { fields: keyedBy(fields, ({ name }) => name), unparsedLines };
};

export const pythonWheelHeaderValue = (
  fields: PythonWheelHeaders,
  name: string,
  repeated: string[],
  missing?: string[],
): string | null => {
  const selected = uniqueKeyed(fields, name);
  if (!selected.ok) {
    repeated.push(name);
    return null;
  }
  if (selected.value === undefined || selected.value.value === "") {
    missing?.push(name);
    return null;
  }
  return selected.value.value;
};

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

export interface PythonWheelEntryPointDuplicates {
  count: number;
  readonly firstIndex: number;
}

const sharesScriptName = (
  group: string,
  name: string,
  namesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
): boolean => {
  if (group === "console_scripts")
    return namesByGroup.get("gui_scripts")?.has(name) === true;
  if (group === "gui_scripts")
    return namesByGroup.get("console_scripts")?.has(name) === true;
  return false;
};

/**
 * Read `entry_points.txt`: `[group]` sections holding `name = value` lines.
 * `#` and `;` start a comment line. The value is the declared object
 * reference text; it is not resolved or imported.
 */
export const parsePythonWheelEntryPoints = (
  text: string,
): {
  entries: PythonWheelEntryPoint[];
  unparsedLines: number;
  duplicates: PythonWheelEntryPointDuplicates | undefined;
  sharedScripts: PythonWheelEntryPointDuplicates | undefined;
} => {
  const entries: PythonWheelEntryPoint[] = [];
  const namesByGroup = new Map<string, Set<string>>();
  let duplicates: PythonWheelEntryPointDuplicates | undefined;
  let sharedScripts: PythonWheelEntryPointDuplicates | undefined;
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
    const names = namesByGroup.get(group);
    if (names?.has(name)) {
      duplicates ??= { count: 0, firstIndex: entries.length };
      duplicates.count += 1;
    } else {
      if (sharesScriptName(group, name, namesByGroup)) {
        sharedScripts ??= { count: 0, firstIndex: entries.length };
        sharedScripts.count += 1;
      }
      if (names === undefined) namesByGroup.set(group, new Set([name]));
      else names.add(name);
    }
    entries.push({ group, name, value: line.slice(equals + 1).trim() });
  }
  return { entries, unparsedLines, duplicates, sharedScripts };
};

export interface PythonWheelRecordRow {
  readonly path: string;
  readonly algorithm: string | null;
  /** urlsafe-base64 digest without padding; null when the hash field is empty. */
  readonly digest: string | null;
  readonly size: number | "out-of-range" | null;
}

const recordSize = (text: string): PythonWheelRecordRow["size"] => {
  if (!/^\d+$/u.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : "out-of-range";
};

/** Fields a RECORD row has; a row keeps no more than these while it is read. */
const RECORD_FIELDS = 3;
const RECORD_SCAN_BATCH_LENGTH = 4_096;
export const PYTHON_WHEEL_RECORD_CHECKPOINT = Symbol(
  "Python wheel RECORD checkpoint",
);

function* csvRows(
  text: string,
): Generator<
  | { readonly fields: string[]; readonly count: number }
  | typeof PYTHON_WHEEL_RECORD_CHECKPOINT,
  void
> {
  let fields: string[] = [];
  let count = 0;
  let field = "";
  let quoted = false;
  let fieldStarted = false;
  let rowStarted = false;
  let nextCheckpoint = RECORD_SCAN_BATCH_LENGTH;
  const endField = () => {
    if (count < RECORD_FIELDS) fields.push(field);
    count += 1;
    field = "";
    fieldStarted = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    if (index >= nextCheckpoint) {
      nextCheckpoint += RECORD_SCAN_BATCH_LENGTH;
      yield PYTHON_WHEEL_RECORD_CHECKPOINT;
    }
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

export function* pythonWheelRecordSteps(
  text: string,
): Generator<
  PythonWheelRecordRow | undefined | typeof PYTHON_WHEEL_RECORD_CHECKPOINT,
  void
> {
  for (const row of csvRows(text)) {
    if (row === PYTHON_WHEEL_RECORD_CHECKPOINT) {
      yield row;
      continue;
    }
    const { fields, count } = row;
    const [path, hash, size] = fields;
    const equals = hash?.indexOf("=") ?? -1;
    if (
      count !== RECORD_FIELDS ||
      path === undefined ||
      path === "" ||
      hash === undefined ||
      size === undefined ||
      (hash !== "" && equals <= 0)
    ) {
      yield undefined;
      continue;
    }
    const digest =
      hash === "" ? null : hash.slice(equals + 1).replace(/=+$/u, "");
    if (digest === "") {
      yield undefined;
      continue;
    }
    yield {
      path,
      algorithm: hash === "" ? null : hash.slice(0, equals).toLowerCase(),
      digest,
      size: recordSize(size),
    };
  }
}
