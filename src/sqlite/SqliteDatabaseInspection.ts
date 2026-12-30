import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Budget } from "../domain/budget.js";
import { jsonParts } from "../domain/jsonSerialization.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import {
  DEFAULT_SQLITE_INPUT_BYTES,
  SQLITE_ROW_LIMIT_DEFAULT,
  sqliteCatalogSpelling,
  sqliteSchemaHasObjectDeclaration,
  sqliteSchemaScope,
  type InspectSqliteDatabaseInput,
  type SqliteDatabase,
  type SqliteValue,
} from "../domain/sqlite/sqliteDatabase.js";
import {
  SQLITE_CORRUPT,
  SQLITE_DATABASE_LIMITS,
  SQLITE_ERROR,
  SQLITE_TOOBIG,
  SqliteColumnEvaluationFailure,
  SqliteColumnLimitFailure,
  SqliteInspectionFailure,
  SqliteNotADatabaseFailure,
  sqlitePrimaryResultCode,
} from "./SqliteDatabaseLimits.js";
import { errorMessage } from "../kernel/errorMessage.js";

const natural = z
  .bigint()
  .nonnegative()
  .max(BigInt(Number.MAX_SAFE_INTEGER))
  .transform(Number);
const schemaRow = z.object({
  type: z.enum(["table", "index", "view", "trigger"]),
  name: z.instanceof(Uint8Array),
  tbl_name: z.instanceof(Uint8Array),
  rootpage: natural,
  sql: z.instanceof(Uint8Array).nullable().optional(),
});
const tableRow = z.object({
  display_name: z.string(),
  name: z.instanceof(Uint8Array),
  type: z.enum(["table", "view", "virtual", "shadow"]),
  ncol: natural,
  wr: z.bigint(),
  strict: z.bigint(),
});
const columnRow = z.object({
  cid: natural,
  name: z.instanceof(Uint8Array),
  type: z.instanceof(Uint8Array),
  notnull: z.bigint(),
  dflt_value: z.instanceof(Uint8Array).nullable(),
  pk: natural,
  hidden: z
    .bigint()
    .transform(Number)
    .pipe(z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])),
});
const arrayRow = z.array(
  z.union([
    z.null(),
    z.bigint(),
    z.custom<number>(
      (value) => typeof value === "number" && !Number.isNaN(value),
    ),
    z.instanceof(Uint8Array),
  ]),
);
const encodingSchema = z.enum(["UTF-8", "UTF-16le", "UTF-16be"]);
const cellByteLengths = z.array(z.bigint().nonnegative());
type ArrayRowValue = z.output<typeof arrayRow>[number];

const parseCellByteLengthsFast = (raw: unknown): bigint[] => {
  if (Array.isArray(raw)) {
    let valid = true;
    for (let index = 0; index < raw.length; index += 1) {
      const value = raw[index];
      if (typeof value !== "bigint" || value < 0n) {
        valid = false;
        break;
      }
    }
    if (valid) return raw as bigint[];
  }
  return cellByteLengths.parse(raw);
};

const parseArrayRowFast = (raw: unknown): ArrayRowValue[] => {
  if (Array.isArray(raw)) {
    let valid = true;
    for (let index = 0; index < raw.length; index += 1) {
      const value = raw[index];
      if (
        value !== null &&
        typeof value !== "bigint" &&
        !(value instanceof Uint8Array) &&
        !(typeof value === "number" && !Number.isNaN(value))
      ) {
        valid = false;
        break;
      }
    }
    if (valid) return raw as ArrayRowValue[];
  }
  return arrayRow.parse(raw);
};
type DatabaseEncoding = z.output<typeof encodingSchema>;
type Inspection = Pick<
  SqliteDatabase,
  "engine" | "database_encoding" | "schema" | "rows" | "limitations"
>;
type SelectedTableFacts = Pick<
  SqliteDatabase["schema"]["tables"][number],
  "name" | "kind" | "columns" | "without_rowid"
> & {
  readonly orderKey?: RowKeyFacts;
};

const replyExhausted = (): SqliteInspectionFailure =>
  new SqliteInspectionFailure(
    "output-limit",
    "Complete SQLite evidence exceeds the 16 MiB JSON reply budget; no partial success was returned.",
  );

const DIRECT_ROW_JSON_BYTES = 16 * 1024;
const CELL_JSON_FIXED_BYTES_UPPER_BOUND = 128;
const CELL_JSON_BYTES_PER_PAYLOAD_BYTE_UPPER_BOUND = 8;

class OutputBudget {
  readonly #bytes = new Budget(SQLITE_DATABASE_LIMITS.outputBytes);
  constructor() {
    this.#bytes.charge(1024, replyExhausted);
  }
  retain(value: unknown): void {
    this.#bytes.charge(1, replyExhausted);
    for (const part of jsonParts(value))
      this.#bytes.charge(Buffer.byteLength(part), replyExhausted);
  }
  retainRow(row: SqliteValue[], payloadBytes: number): void {
    const maximumEncodedBytes =
      2 +
      row.length * CELL_JSON_FIXED_BYTES_UPPER_BOUND +
      payloadBytes * CELL_JSON_BYTES_PER_PAYLOAD_BYTE_UPPER_BOUND;
    if (maximumEncodedBytes > DIRECT_ROW_JSON_BYTES) {
      this.retain(row);
      return;
    }
    this.#bytes.charge(
      1 + Buffer.byteLength(JSON.stringify(row)),
      replyExhausted,
    );
  }
  beforeDecode(row: z.output<typeof arrayRow>): number {
    let payloadBytes = 0;
    for (const value of row)
      if (value instanceof Uint8Array) payloadBytes += value.length - 1;
    if (payloadBytes * 2 > this.#bytes.remaining)
      throw new SqliteInspectionFailure(
        "output-limit",
        "Selected cells exceed the 16 MiB reply budget before text/hex expansion.",
      );
    return payloadBytes;
  }
  beforeProjection(lengths: readonly bigint[]): void {
    const encodedBytes = lengths.reduce(
      (total, length) => total + length * 2n,
      BigInt(lengths.length * 64),
    );
    if (encodedBytes > BigInt(this.#bytes.remaining))
      throw new SqliteInspectionFailure(
        "output-limit",
        "Selected row byte lengths exceed the 16 MiB reply budget before hex projection.",
      );
  }
}
const quoteIdentifier = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;
const missingSelectedTable = (name: string): SqliteInspectionFailure =>
  new SqliteInspectionFailure(
    "selection",
    `Selected ordinary table does not exist with that exact name: ${name}`,
  );
const sqliteNameBytesKey = (name: Uint8Array): string =>
  Buffer.from(name).toString("hex");
const sqliteIdentifierBytesKey = (
  name: Uint8Array,
  encoding: DatabaseEncoding,
): string => {
  const bytes = Buffer.from(name);
  if (encoding === "UTF-8") {
    for (let index = 0; index < bytes.length; index += 1)
      if (bytes[index]! >= 0x41 && bytes[index]! <= 0x5a)
        bytes[index] = bytes[index]! + 0x20;
  } else {
    const asciiOffset = encoding === "UTF-16le" ? 0 : 1;
    for (let index = 0; index + 1 < bytes.length; index += 2) {
      const letter = bytes[index + asciiOffset]!;
      if (
        bytes[index + (1 - asciiOffset)] === 0 &&
        letter >= 0x41 &&
        letter <= 0x5a
      )
        bytes[index + asciiOffset] = letter + 0x20;
    }
  }
  return bytes.toString("hex");
};
interface Snapshot {
  readonly connection: DatabaseSync;
  readonly schema: string;
}

const sqliteNameBytes = (
  snapshot: Snapshot,
  name: string,
): Uint8Array | undefined => {
  const row = z
    .object({ name: z.instanceof(Uint8Array) })
    .optional()
    .parse(
      snapshot.connection
        .prepare(
          "SELECT CAST(name AS BLOB) AS name FROM temp.pragma_table_list WHERE schema = ? AND name = ? COLLATE BINARY",
        )
        .get(snapshot.schema, name),
    );
  return row?.name;
};
const FATAL_UTF16_DECODERS: Readonly<
  Record<Exclude<DatabaseEncoding, "UTF-8">, TextDecoder>
> = {
  "UTF-16le": new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }),
  "UTF-16be": new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true }),
};

const LENIENT_TEXT_DECODERS: Readonly<Record<DatabaseEncoding, TextDecoder>> = {
  "UTF-8": new TextDecoder("utf-8", { ignoreBOM: true }),
  "UTF-16le": new TextDecoder("utf-16le", { ignoreBOM: true }),
  "UTF-16be": new TextDecoder("utf-16be", { ignoreBOM: true }),
};

const decodeSchemaText = (
  value: Uint8Array,
  encoding: DatabaseEncoding,
  label: string,
): string => {
  try {
    return encoding === "UTF-8"
      ? decodeStrictUtf8(value, "preserve")
      : FATAL_UTF16_DECODERS[encoding].decode(value);
  } catch (cause: unknown) {
    throw new SqliteInspectionFailure(
      "malformed",
      `SQLite schema ${label} contains malformed ${encoding} text: ${errorMessage(cause)}`,
    );
  }
};

const TEXT_CELL = 0;
const BLOB_CELL = 1;

const registerCellBytes = (db: DatabaseSync): void => {
  db.function(
    "rea_cell_bytes",
    { deterministic: true, directOnly: true },
    (kind, bytes) => {
      if (
        (kind !== TEXT_CELL && kind !== BLOB_CELL) ||
        !(bytes instanceof Uint8Array)
      )
        throw new TypeError(
          "Expected a text or blob cell and its stored bytes",
        );
      const result = Buffer.allocUnsafe(bytes.length + 1);
      result[0] = kind;
      result.set(bytes, 1);
      return result;
    },
  );
};

const cell = (
  value: z.output<typeof arrayRow>[number],
  encoding: DatabaseEncoding,
): SqliteValue => {
  if (value === null) return { type: "null" };
  if (typeof value === "bigint")
    return { type: "integer", value: String(value) };
  if (typeof value === "number")
    return {
      type: "real",
      value:
        value === Infinity
          ? "Infinity"
          : value === -Infinity
            ? "-Infinity"
            : Object.is(value, -0)
              ? "-0"
              : value,
    };
  const bytes = Buffer.from(
    value.buffer,
    value.byteOffset + 1,
    value.byteLength - 1,
  );
  if (value[0] === BLOB_CELL)
    return { type: "blob", hex: bytes.toString("hex") };
  return {
    type: "text",
    value: LENIENT_TEXT_DECODERS[encoding].decode(bytes),
    bytes_hex: bytes.toString("hex"),
    encoding,
  };
};

const readColumns = (
  snapshot: Snapshot,
  name: string,
  context: {
    readonly budget: OutputBudget;
    readonly encoding: DatabaseEncoding;
    readonly selectedColumns?: readonly string[] | undefined;
  },
): SqliteDatabase["schema"]["tables"][number]["columns"] => {
  const { budget, encoding, selectedColumns } = context;
  const columns: SqliteDatabase["schema"]["tables"][number]["columns"] = [];
  const selection =
    selectedColumns === undefined
      ? ""
      : " WHERE CAST(name AS BLOB) IN (SELECT CAST(value AS BLOB) FROM temp.json_each(?))";
  const parameters =
    selectedColumns === undefined
      ? []
      : [JSON.stringify([...new Set(selectedColumns)])];
  for (const raw of snapshot.connection
    .prepare(
      `SELECT cid, CAST(name AS BLOB) AS name, CAST(type AS BLOB) AS type, "notnull", CAST(dflt_value AS BLOB) AS dflt_value, pk, hidden FROM temp.pragma_table_xinfo(?, ?)${selection}`,
    )
    .iterate(name, snapshot.schema, ...parameters)) {
    const value = columnRow.parse(raw);
    const column = {
      cid: value.cid,
      name: decodeSchemaText(value.name, encoding, "column name"),
      declared_type: decodeSchemaText(value.type, encoding, "column type"),
      not_null: value.notnull !== 0n,
      default_sql:
        value.dflt_value === null
          ? null
          : decodeSchemaText(value.dflt_value, encoding, "column default"),
      primary_key_position: value.pk,
      hidden: value.hidden,
    };
    budget.retain(column);
    columns.push(column);
  }
  return columns.sort((left, right) => left.cid - right.cid);
};

type RowKeyFacts = {
  readonly primaryKeyColumns: readonly string[];
  readonly rowidAlias: string | undefined;
};

const ROWID_ALIASES = ["rowid", "_rowid_", "oid"] as const;

const ASCII_CHARACTER_BYTES: Readonly<Record<DatabaseEncoding, number>> = {
  "UTF-8": 1,
  "UTF-16le": 2,
  "UTF-16be": 2,
};

const asciiLower = (
  bytes: Uint8Array,
  encoding: DatabaseEncoding,
): string | undefined => {
  const text = LENIENT_TEXT_DECODERS[encoding].decode(bytes);
  return /\P{ASCII}/u.test(text) ? undefined : text.toLowerCase();
};

const readPrimaryKeyIndexName = (
  snapshot: Snapshot,
  table: string,
): Uint8Array | undefined => {
  const index = snapshot.connection
    .prepare(
      "SELECT CAST(name AS BLOB) AS name FROM temp.pragma_index_list(?, ?) WHERE origin = 'pk'",
    )
    .get(table, snapshot.schema);
  return z
    .object({ name: z.instanceof(Uint8Array) })
    .optional()
    .parse(index)?.name;
};

const readDeclaredRowidAlias = (
  snapshot: Snapshot,
  table: string,
  name: Uint8Array | undefined,
  encoding: DatabaseEncoding,
): string | undefined => {
  if (
    name === undefined ||
    readPrimaryKeyIndexName(snapshot, table) !== undefined
  )
    return undefined;
  try {
    return decodeSchemaText(name, encoding, "rowid alias");
  } catch (cause: unknown) {
    if (cause instanceof SqliteInspectionFailure) return undefined;
    throw cause;
  }
};

const readRowKeyFacts = (
  snapshot: Snapshot,
  name: string,
  encoding: DatabaseEncoding,
): RowKeyFacts => {
  const maximumAliasBytes =
    Math.max(...ROWID_ALIASES.map((alias) => alias.length)) *
    ASCII_CHARACTER_BYTES[encoding];

  const row = z
    .object({ wr: z.union([z.bigint(), z.number()]) })
    .optional()
    .parse(
      snapshot.connection
        .prepare(
          "SELECT wr FROM temp.pragma_table_list WHERE schema = ? AND name = ?",
        )
        .get(snapshot.schema, name) ?? undefined,
    );
  const withoutRowid = row !== undefined && row.wr !== 0 && row.wr !== 0n;
  const shadowed = new Set<string>();
  const primaryKeyColumns: string[] = [];
  let declaredKey: Uint8Array | undefined;
  for (const raw of snapshot.connection
    .prepare(
      "SELECT cid, CAST(name AS BLOB) AS name, pk FROM temp.pragma_table_xinfo(?, ?) WHERE hidden IN (0, 2, 3) ORDER BY cid",
    )
    .iterate(name, snapshot.schema)) {
    const value = z
      .object({
        cid: z.union([z.bigint(), z.number()]),
        name: z.instanceof(Uint8Array),
        pk: z.union([z.bigint(), z.number()]),
      })
      .parse(raw);
    const alias =
      value.name.length <= maximumAliasBytes
        ? asciiLower(value.name, encoding)
        : undefined;
    if (
      alias !== undefined &&
      (ROWID_ALIASES as readonly string[]).includes(alias)
    )
      shadowed.add(alias);
    const pk = Number(value.pk);
    if (pk <= 0) continue;
    if (withoutRowid) {
      primaryKeyColumns.push(
        decodeSchemaText(value.name, encoding, "primary key column"),
      );
    } else if (pk === 1) {
      declaredKey = value.name;
    }
  }
  const rowidAlias = withoutRowid
    ? undefined
    : (ROWID_ALIASES.find((spelling) => !shadowed.has(spelling)) ??
      readDeclaredRowidAlias(snapshot, name, declaredKey, encoding));
  return { primaryKeyColumns, rowidAlias };
};

const readSchema = (
  snapshot: Snapshot,
  input: InspectSqliteDatabaseInput,
  context: {
    readonly budget: OutputBudget;
    readonly limitations: string[];
    readonly encoding: DatabaseEncoding;
  },
): {
  schema: SqliteDatabase["schema"];
  selectedTable: SelectedTableFacts | undefined;
} => {
  const { budget, limitations, encoding } = context;
  const scope = sqliteSchemaScope(input);
  const selectedName = scope === "selected_table" ? input.table : undefined;
  if (scope === "selected_table" && selectedName === undefined)
    throw new SqliteInspectionFailure(
      "selection",
      "Selected-table schema scope requires an exact table name.",
    );
  let selectedTable: SelectedTableFacts | undefined;
  const metadata = new Map<string, z.output<typeof tableRow>>();
  const selectedBytes =
    selectedName === undefined
      ? undefined
      : sqliteNameBytes(snapshot, sqliteCatalogSpelling(selectedName));
  const selectedKey =
    selectedBytes === undefined ? undefined : sqliteNameBytesKey(selectedBytes);
  const selectedIdentifierKey =
    selectedBytes === undefined
      ? undefined
      : sqliteIdentifierBytesKey(selectedBytes, encoding);
  const underscore =
    encoding === "UTF-8"
      ? Buffer.from("_")
      : encoding === "UTF-16le"
        ? Buffer.from([0x5f, 0])
        : Buffer.from([0, 0x5f]);
  const unresolvedVirtualTables: { name: string; prefix: string }[] = [];
  const catalogNameBudget = new OutputBudget();
  for (const raw of snapshot.connection
    .prepare(
      "SELECT name AS display_name, CAST(name AS BLOB) AS name, type, ncol, wr, strict FROM temp.pragma_table_list WHERE schema = ?",
    )
    .iterate(snapshot.schema)) {
    const value = tableRow.parse(raw);
    const nameKey = sqliteNameBytesKey(value.name);
    if (selectedName === undefined) {
      catalogNameBudget.retain(value.display_name);
      metadata.set(nameKey, value);
    } else if (nameKey === selectedKey) {
      metadata.set(nameKey, value);
    }
    if (value.type === "virtual" && value.ncol === 0) {
      const virtualName = value.display_name;
      const prefix = `${sqliteIdentifierBytesKey(value.name, encoding)}${underscore.toString("hex")}`;
      if (
        selectedKey === undefined ||
        (unresolvedVirtualTables.length === 0 &&
          selectedIdentifierKey?.startsWith(prefix) === true)
      )
        unresolvedVirtualTables.push({ name: virtualName, prefix });
    }
  }
  let foldedNames: Map<string, string> | undefined;
  const dependentTable = (
    written: string,
    writtenBytes: Uint8Array,
  ): string => {
    if (selectedName !== undefined) return selectedName;
    foldedNames ??= new Map(
      [...metadata.values()].flatMap((listed) => {
        try {
          const name = decodeSchemaText(listed.name, encoding, "name");
          return [
            [sqliteIdentifierBytesKey(listed.name, encoding), name] as const,
          ];
        } catch (cause: unknown) {
          if (
            !(cause instanceof SqliteInspectionFailure) ||
            cause.reason !== "malformed"
          )
            throw cause;
          return [];
        }
      }),
    );
    return (
      foldedNames.get(sqliteIdentifierBytesKey(writtenBytes, encoding)) ??
      written
    );
  };
  const shadowParentOf = (
    name: Uint8Array,
    listed: z.output<typeof tableRow>,
  ): (typeof unresolvedVirtualTables)[number] | undefined => {
    if (listed.type !== "table") return undefined;
    const identifier = sqliteIdentifierBytesKey(name, encoding);
    return unresolvedVirtualTables.find((parent) =>
      identifier.startsWith(parent.prefix),
    );
  };
  const selected =
    selectedKey === undefined ? undefined : metadata.get(selectedKey);
  if (selectedName !== undefined && selected === undefined)
    throw missingSelectedTable(selectedName);
  const selectedShadowParent =
    selectedName === undefined || selected === undefined
      ? undefined
      : selectedBytes === undefined
        ? undefined
        : shadowParentOf(selectedBytes, selected);
  const inputTableBytes =
    input.table === undefined
      ? undefined
      : sqliteNameBytes(snapshot, sqliteCatalogSpelling(input.table));
  const inputTableKey =
    inputTableBytes === undefined
      ? undefined
      : sqliteNameBytesKey(inputTableBytes);
  const selectedRowSource =
    inputTableKey === undefined ? undefined : metadata.get(inputTableKey);
  const selectedRowSourceName = selectedRowSource?.display_name;
  if (
    input.table !== undefined &&
    !sqliteSchemaHasObjectDeclaration(input.table) &&
    selectedRowSource?.type === "table" &&
    selectedRowSourceName !== undefined
  )
    selectedTable = {
      name: selectedRowSourceName,
      kind: selectedRowSource.type,
      columns: readColumns(snapshot, selectedRowSourceName, {
        budget: new OutputBudget(),
        encoding,
        selectedColumns: input.columns,
      }),
      without_rowid: selectedRowSource.wr !== 0n,
      orderKey: readRowKeyFacts(snapshot, selectedRowSourceName, encoding),
    };
  const foldDependents =
    selected?.type === "table" && selectedShadowParent === undefined;
  const schema: SqliteDatabase["schema"] = {
    scope,
    completeness: "complete",
    tables: [],
    indexes: [],
    views: [],
    triggers: [],
  };
  const declaration = scope === "inventory" ? "" : ", CAST(sql AS BLOB) AS sql";
  const selection =
    scope === "selected_table"
      ? ` WHERE tbl_name = ? COLLATE ${foldDependents ? "NOCASE" : "BINARY"}`
      : "";
  const statement = snapshot.connection.prepare(
    `SELECT type, CAST(name AS BLOB) AS name, CAST(tbl_name AS BLOB) AS tbl_name, rootpage${declaration} FROM ${quoteIdentifier(snapshot.schema)}.sqlite_schema${selection}`,
  );
  for (const raw of statement.iterate(
    ...(selectedName === undefined ? [] : [selectedName]),
  )) {
    const parsed = schemaRow.parse(raw);
    const value = {
      ...parsed,
      name: decodeSchemaText(parsed.name, encoding, "name"),
      tbl_name: decodeSchemaText(parsed.tbl_name, encoding, "table"),
      sql:
        parsed.sql === undefined
          ? undefined
          : parsed.sql === null
            ? null
            : decodeSchemaText(parsed.sql, encoding, "sql"),
    };
    if (value.type === "table") {
      const listed = metadata.get(sqliteNameBytesKey(parsed.name));
      if (listed === undefined || listed.type === "view")
        throw new SqliteInspectionFailure(
          "malformed",
          `SQLite schema/table inventory mismatch: ${value.name}`,
        );
      const possibleShadowParent =
        sqliteNameBytesKey(parsed.name) === selectedKey
          ? selectedShadowParent
          : shadowParentOf(parsed.name, listed);
      const table: SqliteDatabase["schema"]["tables"][number] = {
        name: value.name,
        ...(scope === "inventory" ? {} : { sql: value.sql }),
        root_page: value.rootpage,
        kind: possibleShadowParent === undefined ? listed.type : "unknown",
        without_rowid: listed.wr !== 0n,
        strict: listed.strict !== 0n,
        column_count:
          listed.type === "virtual" && listed.ncol === 0 ? null : listed.ncol,
        columns_completeness: "complete",
        columns: [],
      };
      if (possibleShadowParent !== undefined)
        limitations.push(
          `SQLite could not resolve virtual table ${possibleShadowParent.name}. Table ${value.name} may be its shadow table; its kind is unknown and row inspection is unavailable.`,
        );
      budget.retain(table);
      if (scope === "inventory") table.columns_completeness = "not_requested";
      if (listed.type === "virtual" && scope !== "inventory") {
        table.columns_completeness = "unsupported";
        limitations.push(
          `Virtual table column expansion is not performed: ${value.name}. Its complete stored CREATE statement is retained.`,
        );
      } else if (
        listed.type !== "virtual" &&
        (scope !== "inventory" || input.table === value.name)
      ) {
        const columns = readColumns(snapshot, value.name, {
          budget: scope === "inventory" ? new OutputBudget() : budget,
          encoding,
          selectedColumns: scope === "inventory" ? input.columns : undefined,
        });
        if (input.table === value.name)
          selectedTable = {
            name: table.name,
            kind: table.kind,
            columns,
            without_rowid: table.without_rowid,
            ...(table.kind === "table"
              ? { orderKey: readRowKeyFacts(snapshot, value.name, encoding) }
              : {}),
          };
        if (scope !== "inventory") table.columns = columns;
      }
      if (input.table === value.name && selectedTable === undefined)
        selectedTable = {
          name: table.name,
          kind: table.kind,
          columns: table.columns,
          without_rowid: table.without_rowid,
          ...(table.kind === "table"
            ? { orderKey: readRowKeyFacts(snapshot, value.name, encoding) }
            : {}),
        };
      schema.tables.push(table);
    } else if (value.type === "index") {
      const index: SqliteDatabase["schema"]["indexes"][number] = {
        name: value.name,
        table: dependentTable(value.tbl_name, parsed.tbl_name),
        ...(scope === "inventory" ? {} : { sql: value.sql }),
        root_page: value.rootpage,
      };
      budget.retain(index);
      if (input.include_index_terms === true) {
        index.terms = readIndexTerms(snapshot, parsed.name, {
          budget,
          encoding,
        });
      }
      schema.indexes.push(index);
    } else if (value.type === "view") {
      const view = {
        name: value.name,
        ...(scope === "inventory" ? {} : { sql: value.sql }),
      };
      budget.retain(view);
      schema.views.push(view);
    } else {
      const trigger = {
        name: value.name,
        table: dependentTable(value.tbl_name, parsed.tbl_name),
        ...(scope === "inventory" ? {} : { sql: value.sql }),
      };
      budget.retain(trigger);
      schema.triggers.push(trigger);
    }
  }
  return { schema, selectedTable };
};

const cellByteLength = (name: string): string => {
  const column = quoteIdentifier(name);
  return `CASE typeof(${column}) WHEN 'text' THEN length(CAST(${column} AS BLOB)) WHEN 'blob' THEN length(${column}) ELSE 0 END`;
};

const storedColumnNames = (
  snapshot: Snapshot,
  table: string,
  encoding: DatabaseEncoding,
): string[] => {
  const names: string[] = [];
  for (const raw of snapshot.connection
    .prepare(
      "SELECT CAST(name AS BLOB) AS name FROM temp.pragma_table_xinfo(?, ?) WHERE hidden IN (0, 3) ORDER BY cid",
    )
    .iterate(table, snapshot.schema)) {
    const { name } = z.object({ name: z.instanceof(Uint8Array) }).parse(raw);
    try {
      names.push(decodeSchemaText(name, encoding, "column name"));
    } catch (cause: unknown) {
      if (!(cause instanceof SqliteInspectionFailure)) throw cause;
    }
  }
  return names;
};

const resultColumnLimitFailure = (
  db: DatabaseSync,
  cause: unknown,
  selectedColumns: number,
): SqliteColumnLimitFailure | undefined => {
  const code = sqlitePrimaryResultCode(cause);
  if (code !== SQLITE_ERROR && code !== SQLITE_TOOBIG) return undefined;
  const engineColumnLimit = db.limits.column;
  if (
    !Number.isSafeInteger(engineColumnLimit) ||
    engineColumnLimit <= 0 ||
    selectedColumns <= engineColumnLimit
  )
    return undefined;
  return new SqliteColumnLimitFailure(
    `SQLite cannot return ${String(selectedColumns)} selected result columns; this connection permits at most ${String(engineColumnLimit)}: ${errorMessage(
      cause,
    )}`,
    selectedColumns,
    engineColumnLimit,
  );
};

const rowEvaluationFailure = (
  snapshot: Snapshot,
  cause: unknown,
  selection: {
    readonly table: SelectedTableFacts;
    readonly columns: readonly string[];
    readonly source: string;
    readonly clause: string;
    readonly limit: number;
    readonly offset: number;
    readonly encoding: DatabaseEncoding;
  },
): unknown => {
  const { table, columns, source, clause, limit, offset, encoding } = selection;
  const window = `${source}${clause}`;
  const columnLimit = resultColumnLimitFailure(
    snapshot.connection,
    cause,
    columns.length,
  );
  if (columnLimit !== undefined) return columnLimit;
  if (sqlitePrimaryResultCode(cause) !== SQLITE_ERROR) return cause;
  const unavailable = new SqliteInspectionFailure(
    "row-evaluation",
    `SQLite cannot prepare or evaluate rows of table ${JSON.stringify(table.name)} on REA's read-only connection: ${errorMessage(cause)}`,
  );
  const generated = new Set(
    table.columns
      .filter((column) => column.hidden === 2)
      .map((column) => column.name),
  );
  if (!columns.some((name) => generated.has(name))) return unavailable;
  try {
    snapshot.connection
      .prepare(
        `SELECT count(*) FROM (SELECT 1 FROM ${window} LIMIT ? OFFSET ?)`,
      )
      .get(limit, offset);
  } catch (failure: unknown) {
    return sqlitePrimaryResultCode(failure) === SQLITE_ERROR
      ? unavailable
      : failure;
  }
  const probe = (name: string): { readonly failure: unknown } | undefined => {
    try {
      snapshot.connection
        .prepare(
          `SELECT count(${cellByteLength(name)}) FROM (SELECT ${quoteIdentifier(name)} FROM ${window} LIMIT ? OFFSET ?)`,
        )
        .get(limit, offset);
      return undefined;
    } catch (failure: unknown) {
      return { failure };
    }
  };
  const failures = new Map<string, unknown>();
  for (const name of new Set(columns)) {
    const failed = probe(name);
    if (failed !== undefined) failures.set(name, failed.failure);
  }
  if (
    ![...failures].some(
      ([name, failure]) =>
        generated.has(name) &&
        sqlitePrimaryResultCode(failure) === SQLITE_ERROR,
    )
  )
    return unavailable;
  const remaining = columns.filter((name) => !failures.has(name));
  const readableStoredColumns = (): string[] => {
    try {
      return storedColumnNames(snapshot, table.name, encoding).filter(
        (name) => !failures.has(name) && probe(name) === undefined,
      );
    } catch {
      // Discovery only refines recovery; it must not replace the attributed failure.
      return [];
    }
  };
  return new SqliteColumnEvaluationFailure(
    `SQLite cannot evaluate selected column(s) of table ${JSON.stringify(table.name)} on REA's read-only connection: ${[
      ...failures,
    ]
      .map(
        ([name, failure]) =>
          `${JSON.stringify(name)}: ${errorMessage(failure)}`,
      )
      .join("; ")}`,
    remaining.length > 0 ? remaining : readableStoredColumns(),
  );
};

type RowOrder = {
  readonly order: "rowid" | "primary_key" | "unspecified";
  readonly clause: string;
};

const indexTermRow = z.object({
  seqno: natural,
  cid: z
    .bigint()
    .min(-2n)
    .max(BigInt(Number.MAX_SAFE_INTEGER))
    .transform(Number),
  name: z.instanceof(Uint8Array).nullable(),
  desc: z.union([z.bigint(), z.number()]),
  coll: z.instanceof(Uint8Array),
  key: z.union([z.bigint(), z.number()]),
});

const readIndexTerms = (
  snapshot: Snapshot,
  indexName: Uint8Array,
  context: {
    readonly budget: OutputBudget;
    readonly encoding: DatabaseEncoding;
  },
): NonNullable<SqliteDatabase["schema"]["indexes"][number]["terms"]> => {
  const { budget, encoding } = context;
  const terms: NonNullable<
    SqliteDatabase["schema"]["indexes"][number]["terms"]
  > = [];
  for (const raw of snapshot.connection
    .prepare(
      'SELECT seqno, cid, CAST(name AS BLOB) AS name, "desc", CAST(coll AS BLOB) AS coll, "key" FROM temp.pragma_index_xinfo(CAST(? AS BLOB), ?) ORDER BY seqno',
    )
    .iterate(indexName, snapshot.schema)) {
    const value = indexTermRow.parse(raw);
    const term = {
      seqno: value.seqno,
      cid: value.cid,
      name:
        value.name === null
          ? null
          : decodeSchemaText(value.name, encoding, "index column"),
      desc: value.desc === 1n || value.desc === 1,
      collation: decodeSchemaText(value.coll, encoding, "collation"),
      key: value.key === 1n || value.key === 1,
    };
    budget.retain(term);
    terms.push(term);
  }
  return terms;
};

const indexKeyRow = z.object({
  name: z.instanceof(Uint8Array),
  desc: z.union([z.bigint(), z.number()]),
  coll: z.instanceof(Uint8Array),
});

const readRowOrder = (
  snapshot: Snapshot,
  table: SelectedTableFacts,
  encoding: DatabaseEncoding,
): RowOrder => {
  const facts = table.orderKey;
  if (facts === undefined) return { order: "unspecified", clause: "" };
  if (!table.without_rowid) {
    const alias = facts.rowidAlias;
    return alias === undefined
      ? { order: "unspecified", clause: "" }
      : { order: "rowid", clause: ` ORDER BY ${quoteIdentifier(alias)}` };
  }
  if (facts.primaryKeyColumns.length === 0)
    return { order: "unspecified", clause: "" };
  const primaryKey = readPrimaryKeyIndexName(snapshot, table.name);
  if (primaryKey === undefined) return { order: "unspecified", clause: "" };
  const missingColumns = new Set(facts.primaryKeyColumns);
  const terms: string[] = [];
  for (const raw of snapshot.connection
    .prepare(
      'SELECT CAST(name AS BLOB) AS name, "desc", CAST(coll AS BLOB) AS coll FROM temp.pragma_index_xinfo(CAST(? AS BLOB), ?) WHERE key = 1 ORDER BY seqno',
    )
    .iterate(primaryKey, snapshot.schema) as Iterable<unknown>) {
    const { name, desc, coll } = indexKeyRow.parse(raw);
    const column = decodeSchemaText(name, encoding, "index column");
    const detail = {
      desc: desc === 1n || desc === 1,
      coll: decodeSchemaText(coll, encoding, "collation"),
    };
    missingColumns.delete(column);
    terms.push(
      `${quoteIdentifier(column)} COLLATE ${quoteIdentifier(detail.coll)}${detail.desc ? " DESC" : ""}`,
    );
  }
  if (missingColumns.size > 0) return { order: "unspecified", clause: "" };
  return { order: "primary_key", clause: ` ORDER BY ${terms.join(", ")}` };
};

const cellProjection = (name: string): string => {
  const column = quoteIdentifier(name);
  return `CASE typeof(${column}) WHEN 'text' THEN rea_cell_bytes(${String(TEXT_CELL)}, CAST(${column} AS BLOB)) WHEN 'blob' THEN rea_cell_bytes(${String(BLOB_CELL)}, ${column}) ELSE ${column} END`;
};

const readRows = (
  snapshot: Snapshot,
  input: InspectSqliteDatabaseInput,
  table: SelectedTableFacts | undefined,
  context: {
    readonly encoding: DatabaseEncoding;
    readonly budget: OutputBudget;
  },
): SqliteDatabase["rows"] => {
  const { encoding, budget } = context;
  if (input.table === undefined) return null;
  if (table === undefined) throw missingSelectedTable(input.table);
  if (table.kind === "unknown")
    throw new SqliteInspectionFailure(
      "selection",
      `SQLite cannot determine whether selected table ${input.table} is a shadow table of an unresolved virtual table. Row inspection requires a confirmed ordinary table.`,
    );
  if (table.kind !== "table")
    throw new SqliteInspectionFailure(
      "selection",
      `Rows from ${table.kind} table ${input.table} are outside the ordinary-table inspection profile.`,
    );
  const limit = input.row_limit ?? SQLITE_ROW_LIMIT_DEFAULT;
  const offset = input.row_offset ?? 0;
  const visibleColumns = table.columns
    .filter((column) => column.hidden !== 1)
    .map((column) => column.name);
  const columns = input.columns ?? visibleColumns;
  const available = new Set(visibleColumns);
  for (const name of columns)
    if (!available.has(name))
      throw new SqliteInspectionFailure(
        "column-selection",
        `Selected column does not exist with that exact name in table ${input.table}: ${name}`,
      );
  const projection = columns.map(cellProjection).join(", ");
  const source = `${quoteIdentifier(snapshot.schema)}.${quoteIdentifier(input.table)} NOT INDEXED`;
  const { order, clause } = readRowOrder(snapshot, table, encoding);
  if (offset > 0 && order === "unspecified")
    throw new SqliteInspectionFailure(
      "row-offset",
      `row_offset requires a stated row order, but no usable row order was established for table ${input.table}. Use row_offset 0 for the first sample.`,
    );
  const window = `${source}${clause} LIMIT ? OFFSET ?`;
  const rows: NonNullable<SqliteDatabase["rows"]> = {
    table: input.table,
    columns,
    values: [],
    row_limit: limit,
    returned_rows: 0,
    truncated: false,
    order,
    row_offset: offset,
    next_row_offset: null,
  };
  try {
    const lengths = snapshot.connection.prepare(
      `SELECT ${columns.map(cellByteLength).join(", ")} FROM ${window}`,
    );
    lengths.setReturnArrays(true);
    for (const raw of lengths.iterate(limit, offset))
      budget.beforeProjection(parseCellByteLengthsFast(raw));
    registerCellBytes(snapshot.connection);
    const statement = snapshot.connection.prepare(
      `SELECT ${projection} FROM ${window}`,
    );
    statement.setReturnArrays(true);
    for (const raw of statement.iterate(limit, offset)) {
      const rawRow = parseArrayRowFast(raw);
      const payloadBytes = budget.beforeDecode(rawRow);
      const values = rawRow.map((value) => cell(value, encoding));
      budget.retainRow(values, payloadBytes);
      rows.values.push(values);
    }
    rows.truncated =
      rows.values.length === limit &&
      snapshot.connection
        .prepare(`SELECT 1 FROM ${source}${clause} LIMIT 1 OFFSET ?`)
        .get(offset + rows.values.length) !== undefined;
  } catch (cause: unknown) {
    throw rowEvaluationFailure(snapshot, cause, {
      table,
      columns,
      source,
      clause,
      limit,
      offset,
      encoding,
    });
  }
  rows.returned_rows = rows.values.length;
  rows.next_row_offset =
    rows.truncated && order !== "unspecified"
      ? offset + rows.returned_rows
      : null;
  return rows;
};

const FOREIGN_SCHEMA_REFERENCE =
  /^malformed database schema \(.*\) - (?:view|trigger) .* cannot reference objects in database (?<schema>.+)$/su;

interface ForeignSchemaReference {
  readonly cause: unknown;
  readonly message: string;
  readonly schema: string;
}

const foreignSchemaReference = (
  cause: unknown,
): ForeignSchemaReference | undefined => {
  if (sqlitePrimaryResultCode(cause) !== SQLITE_CORRUPT) return undefined;
  const message = errorMessage(cause);
  const schema = FOREIGN_SCHEMA_REFERENCE.exec(message)?.groups?.schema;
  return schema === undefined ? undefined : { cause, message, schema };
};

const SNAPSHOT_OPEN_OPTIONS = {
  readOnly: true,
  allowExtension: false,
  readBigInts: true,
  enableDoubleQuotedStringLiterals: false,
  timeout: 0,
  limits: {
    length: SQLITE_DATABASE_LIMITS.outputBytes,
    sqlLength: SQLITE_DATABASE_LIMITS.outputBytes,
  },
} as const;

const attachSnapshot = (
  db: DatabaseSync,
  path: string,
  reference: ForeignSchemaReference,
): void => {
  const attach = db.prepare("ATTACH ? AS ?");
  for (const encoding of encodingSchema.options) {
    db.exec(`PRAGMA encoding='${encoding}'`);
    try {
      attach.run(path, reference.schema);
      return;
    } catch (cause: unknown) {
      if (sqlitePrimaryResultCode(cause) !== SQLITE_ERROR) throw cause;
      if (
        errorMessage(cause) !==
        "attached databases must use the same text encoding as main database"
      )
        throw reference.cause;
    }
  }
  throw reference.cause;
};

export const inspectSqliteDatabaseSnapshot = (
  snapshotPath: string,
  input: InspectSqliteDatabaseInput,
): Inspection => {
  if (statSync(snapshotPath).size === 1) throw new SqliteNotADatabaseFailure();
  try {
    return inspectSnapshot(snapshotPath, input);
  } catch (cause: unknown) {
    const reference = foreignSchemaReference(cause);
    if (reference === undefined) throw cause;
    return inspectSnapshot(snapshotPath, input, reference);
  }
};

const inspectSnapshot = (
  snapshotPath: string,
  input: InspectSqliteDatabaseInput,
  foreignReference?: ForeignSchemaReference,
): Inspection => {
  const db = new DatabaseSync(
    foreignReference === undefined ? snapshotPath : ":memory:",
    SNAPSHOT_OPEN_OPTIONS,
  );
  try {
    const limits: unknown = db.limits;
    const supported = z
      .object({
        length: z.int().positive().max(SQLITE_DATABASE_LIMITS.outputBytes),
        sqlLength: z.int().positive().max(SQLITE_DATABASE_LIMITS.outputBytes),
      })
      .safeParse(limits);
    if (!supported.success)
      throw new SqliteInspectionFailure(
        "unavailable",
        "SQLite inspection requires the native DatabaseSync.limits API to bound untrusted values and SQL. Run REA on a supported Node.js 24.x or 26.x runtime.",
      );
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA mmap_size=0; PRAGMA cell_size_check=ON;",
    );
    if (foreignReference !== undefined)
      attachSnapshot(db, snapshotPath, foreignReference);
    db.exec("BEGIN;");
    const snapshot: Snapshot = {
      connection: db,
      schema: foreignReference?.schema ?? "main",
    };
    const version = z
      .object({ version: z.string() })
      .parse(db.prepare("SELECT sqlite_version() AS version").get()).version;
    const encoding = z
      .object({ encoding: encodingSchema })
      .parse(db.prepare("PRAGMA encoding").get()).encoding;
    const limitations = [
      "Inspects an offline stable file set. Filesystem identity checks detect observed acquisition changes; they do not establish an atomic snapshot of an actively changing database. Supply an application-created backup or quiescent database/WAL pair.",
      "The source database and WAL are never opened by SQLite or modified. A private copy may acquire its own WAL-index sidecar and is removed after inspection.",
      "SQLite reports current schema and selected committed rows from its valid database/WAL state. Deleted records, uncommitted or invalid WAL tails, encrypted databases, forensic recovery, and full integrity verification are outside this profile.",
      "Stored CREATE statements preserve index/view/trigger definitions. Views, triggers, and virtual/shadow table rows are not executed; virtual-table column expansion is unsupported.",
      "Selected rows are a bounded sample; rows.order names the order they were read in, and rows.next_row_offset is null either when the window reaches the end or when rows.order is unspecified, so a truncated sample with no stated order cannot be paged further. Text display may replace invalid sequences; bytes_hex and encoding preserve SQLite's text byte representation, not original on-disk page offsets.",
      `Resource boundaries: at most two concurrent inspections per provider; combined input ${String(input.producer_limits?.input_bytes ?? DEFAULT_SQLITE_INPUT_BYTES)} bytes per inspection (producer_limits.input_bytes), complete worker JSON 16 MiB, native SQLite value/record and SQL statement lengths 16 MiB, owned-worker JavaScript heap ${String(SQLITE_DATABASE_LIMITS.workerHeapMiB)} MiB. The parent applies a separate supervised worker deadline, reported in worker_timeout_ms. These are distinct from total resident memory; an overall native SQLite heap cap is not claimed. Failures return no partial success.`,
    ];
    if (foreignReference !== undefined)
      limitations.push(
        `SQLite could only load this database after REA attached its private copy under the schema name from the following diagnostic. ${foreignReference.message}`,
      );
    const budget = new OutputBudget();
    const { schema, selectedTable } = readSchema(snapshot, input, {
      budget,
      limitations,
      encoding,
    });
    return {
      engine: { name: "SQLite", version },
      database_encoding: encoding,
      schema,
      rows: readRows(snapshot, input, selectedTable, { encoding, budget }),
      limitations,
    };
  } finally {
    db.close();
  }
};
