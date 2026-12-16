import { z } from "zod";
import { bundleResourceBoundResultSchema } from "./bundleResourceRoot.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  type JsonValue,
} from "../jsonValue.js";
import { localPathStringSchema } from "../localPath.js";
import { plistUidValue } from "./plistUid.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
} from "../parseFailure.js";
import { projectPlistValue } from "./plistValue.js";

/**
 * The selected file is intact but is another kind of file, so another tool
 * applies. A malformed NSKeyedArchiver archive is not this error.
 */
export class KeyedArchiveKindError extends ParseFailureError<"unsupported"> {
  override readonly name = "KeyedArchiveKindError";

  constructor(
    message: string,
    /** What the selected file is instead. */
    readonly fileKind: "nib-archive" | "property-list",
  ) {
    super({
      kind: "unsupported",
      format: "keyed-archive",
      detail: message,
      undecodedContent: false,
    });
  }
}

/** Select one archive within the active bundle and optionally one named root. */
export const keyedArchiveInputSchema = z.strictObject({
  path: localPathStringSchema
    .optional()
    .describe(
      'Archive path relative to the active app bundle; required for bundles. For a standalone archive, omit it or use "." or the archive basename.',
    ),
  root: z.string().optional(),
  offset: z.number().int().min(0).default(0),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20_000)
    .default(256)
    .describe(
      "Maximum objects per page. Defaults to 256; page with offset and the result next_offset, up to 20000 per page.",
    ),
});
const linkSchema = z.strictObject({
  source: z.int().nonnegative().nullable(),
  path: z.array(z.union([z.string(), z.int().nonnegative()])),
  target: z.int().nonnegative().nullable(),
  status: z.enum(["resolved", "nil", "unresolved", "malformed"]),
  raw: jsonValueSchema,
});
/** Archive object identity is its original $objects index, never a recursive copy. */
export const keyedArchiveResultSchema = bundleResourceBoundResultSchema(
  z.string(),
  {
    archive_path: z.string(),
    archive_sha256: z.string(),
    archive_format: z.enum(["binary-plist", "xml-plist"]),
    /** The `$archiver` the archive declares, such as `NSKeyedArchiver` or `SCNKeyedArchiver`. */
    archiver: z.string(),
    roots: jsonObjectSchema,
    objects: z.array(
      z.strictObject({
        id: z.int().nonnegative(),
        kind: z.enum([
          "nil",
          "scalar",
          "array",
          "dictionary",
          "class-descriptor",
          "archived-object",
        ]),
        class_id: z.int().nonnegative().nullable(),
        class_name: z.string().nullable(),
        status: z.enum([
          "observed",
          "unknown-class",
          "unresolved-class",
          "nil",
        ]),
        value: jsonValueSchema,
      }),
    ),
    references: z.array(linkSchema),
    total_objects: z.int().nonnegative(),
    total_references: z.int().nonnegative(),
    offset: z.int().nonnegative(),
    next_offset: z.int().nonnegative().nullable(),
    truncated: z.boolean(),
    limitations: z.array(z.string()),
  },
);

const record = (
  value: JsonValue | undefined,
  wrappedScalars: WeakSet<object>,
): Record<string, JsonValue> | undefined =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !wrappedScalars.has(value)
    ? value
    : undefined;

/**
 * The declared archiver of a keyed archive, or undefined for another plist.
 * Foundation decodes a keyed archive whatever its $archiver names; SceneKit
 * writes SCNKeyedArchiver. Another name is an archive only with an $objects
 * table and $top roots, so an ordinary plist keeps the workflow that reads it.
 */
const keyedArchiver = (
  archive: Record<string, JsonValue> | undefined,
  wrappedScalars: WeakSet<object>,
): string | undefined => {
  const archiver = archive?.$archiver;
  if (typeof archiver !== "string") return undefined;
  // A UID projects as an object too, but it is not a $top roots dictionary.
  const top = archive?.$top;
  return archiver === "NSKeyedArchiver" ||
    (Array.isArray(archive?.$objects) &&
      record(top, wrappedScalars) !== undefined &&
      plistUidValue(top) === undefined)
    ? archiver
    : undefined;
};

const archiverMismatch = (
  archive: Record<string, JsonValue> | undefined,
): string => {
  if (archive === undefined) return "its root is not a dictionary";
  if (!Object.hasOwn(archive, "$archiver")) return "it has no $archiver key";
  return typeof archive.$archiver === "string"
    ? `its $archiver is ${JSON.stringify(archive.$archiver)} without an $objects table and $top roots`
    : "its $archiver is not a string";
};

const KEYED_ARCHIVE_FORMAT = "keyed-archive";
/** Decode allowances for one archive; this release has no runtime override. */
const MAX_OBJECT_TABLE_ENTRIES = 200_000;
const MAX_VALUES_PER_SCAN = 200_000;
const MAX_REFERENCE_EDGES = 200_000;

/** Interpret decoded Foundation values without instantiating archive classes. */
export const projectKeyedArchive = (
  value: unknown,
  selection: { root?: string | undefined; offset: number; limit: number },
) => {
  // Classify generated scalar wrappers by their producer identity, never by
  // a caller-controlled $plist_type field in an ordinary dictionary.
  const wrappedScalars = new WeakSet<object>();
  const projected = projectPlistValue(value, (scalar) =>
    wrappedScalars.add(scalar),
  );
  const archive = record(projected.value, wrappedScalars);
  const archiver = keyedArchiver(archive, wrappedScalars);
  if (archive === undefined || archiver === undefined)
    throw new KeyedArchiveKindError(
      `Selected property list is not a keyed archive: ${archiverMismatch(archive)}`,
      "property-list",
    );
  if (!Array.isArray(archive.$objects))
    throw malformedInput(
      KEYED_ARCHIVE_FORMAT,
      "Expected NSKeyedArchiver with an $objects array",
      { field: "$objects" },
    );
  const table = archive.$objects;
  if (table.length > MAX_OBJECT_TABLE_ENTRIES)
    throw decodeLimit(
      KEYED_ARCHIVE_FORMAT,
      `Archive exceeds ${String(MAX_OBJECT_TABLE_ENTRIES)} object-table entries`,
      {
        name: "keyed-archive-object-table-entries",
        maximum: MAX_OBJECT_TABLE_ENTRIES,
      },
    );
  const top = record(archive.$top, wrappedScalars);
  if (top === undefined || Object.keys(top).length === 0)
    throw malformedInput(
      KEYED_ARCHIVE_FORMAT,
      "Keyed archive has no $top roots",
      {
        field: "$top",
      },
    );
  if (selection.root !== undefined && !Object.hasOwn(top, selection.root))
    throw new AnalysisInputError("inspect_keyed_archive", undefined, [
      {
        path: ["root"],
        reason: "invalid_value",
        message: `Archive root does not exist: ${selection.root}. Select one of the archive's $top roots or omit root.`,
        expected: Object.keys(top),
      },
    ]);
  const roots =
    selection.root === undefined
      ? top
      : { [selection.root]: top[selection.root] ?? null };
  const references: z.infer<typeof linkSchema>[] = [];
  /** A value's key or index, linked to the path of the value containing it. */
  type Path =
    | { readonly parent: Path; readonly segment: string | number }
    | undefined;
  type Pending = { readonly value: JsonValue; readonly path: Path };
  const pathSegments = (path: Path): (string | number)[] => {
    const segments: (string | number)[] = [];
    for (let link = path; link !== undefined; link = link.parent)
      segments.push(link.segment);
    return segments.reverse();
  };
  // Nesting needs no bound here: projectPlistValue above refuses the whole
  // archive past MAX_PLIST_DEPTH, and every scanned value sits at least two
  // levels below the archive root ($top or $objects, then its key or index).
  // Values count against the scan's budget as they are queued, so one wide
  // container is refused before its children fill the queue. Each child links
  // to its container's path; only an emitted reference copies its path.
  const scan = (
    source: number | null,
    seed:
      | { readonly value: JsonValue }
      | { readonly fields: Record<string, JsonValue> },
  ) => {
    const pending: Pending[] = [];
    let queued = 0;
    const admit = (count: number) => {
      queued += count;
      if (queued > MAX_VALUES_PER_SCAN)
        throw decodeLimit(
          KEYED_ARCHIVE_FORMAT,
          `Archive exceeds ${String(MAX_VALUES_PER_SCAN)} values per object`,
          {
            name: "keyed-archive-values-per-object",
            maximum: MAX_VALUES_PER_SCAN,
          },
        );
    };
    // The queue is popped from the end, so enqueue in reverse order.
    const enqueueFields = (fields: Record<string, JsonValue>, path: Path) => {
      const keys = Object.keys(fields);
      admit(keys.length);
      for (const key of keys.sort().reverse()) {
        const value = fields[key];
        if (value !== undefined)
          pending.push({ value, path: { parent: path, segment: key } });
      }
    };
    if ("fields" in seed) enqueueFields(seed.fields, undefined);
    else {
      admit(1);
      pending.push({ value: seed.value, path: undefined });
    }
    while (pending.length > 0) {
      const item = pending.pop();
      if (item === undefined) break;
      const fields = record(item.value, wrappedScalars);
      const target = plistUidValue(fields);
      if (target !== undefined) {
        const index =
          Number.isSafeInteger(target) && target >= 0 ? target : null;
        references.push({
          source,
          path: pathSegments(item.path),
          target: index,
          raw: item.value,
          status:
            index === null
              ? "malformed"
              : index >= table.length
                ? "unresolved"
                : index === 0 && table[0] === "$null"
                  ? "nil"
                  : "resolved",
        });
      } else if (Array.isArray(item.value)) {
        admit(item.value.length);
        for (let index = item.value.length - 1; index >= 0; index--) {
          const child = item.value[index];
          if (child !== undefined)
            pending.push({
              value: child,
              path: { parent: item.path, segment: index },
            });
        }
      } else if (fields !== undefined) {
        enqueueFields(fields, item.path);
      }
      if (references.length > MAX_REFERENCE_EDGES)
        throw decodeLimit(
          KEYED_ARCHIVE_FORMAT,
          `Archive exceeds ${String(MAX_REFERENCE_EDGES)} reference edges`,
          {
            name: "keyed-archive-reference-edges",
            maximum: MAX_REFERENCE_EDGES,
          },
        );
    }
  };
  // Root names belong to the `$top` map, not to the encoded value. Scanning
  // that wrapper makes a sole scalar root named `UID` look like a UID marker.
  // Seed one scan with each value under its key to preserve paths and share
  // one value budget across every root.
  scan(null, { fields: roots });
  const objects = table.map((value, id) => {
    scan(id, { value });
    const fields = record(value, wrappedScalars);
    const classUid = plistUidValue(record(fields?.$class, wrappedScalars));
    const classId =
      classUid !== undefined && Number.isSafeInteger(classUid) && classUid >= 0
        ? classUid
        : null;
    const descriptor =
      classId === null ? undefined : record(table[classId], wrappedScalars);
    const className =
      typeof descriptor?.$classname === "string" ? descriptor.$classname : null;
    const isNil = id === 0 && value === "$null";
    return {
      id,
      kind: isNil
        ? ("nil" as const)
        : Array.isArray(value)
          ? ("array" as const)
          : fields === undefined
            ? ("scalar" as const)
            : typeof fields.$classname === "string"
              ? ("class-descriptor" as const)
              : Object.hasOwn(fields, "$class")
                ? ("archived-object" as const)
                : ("dictionary" as const),
      class_id: classId,
      class_name: className,
      status: isNil
        ? ("nil" as const)
        : fields !== undefined && Object.hasOwn(fields, "$class")
          ? className === null
            ? ("unresolved-class" as const)
            : ("unknown-class" as const)
          : ("observed" as const),
      value,
    };
  });
  const end = Math.min(objects.length, selection.offset + selection.limit);
  const page = objects.slice(selection.offset, end);
  const ids = new Set(page.map(({ id }) => id));
  return {
    nonFiniteRealCount: projected.nonFiniteRealCount,
    negativeZeroRealCount: projected.negativeZeroRealCount,
    unknownDateCount: projected.unknownDateCount,
    unknownScalarCount: projected.unknownScalarCount,
    archiver,
    roots,
    objects: page,
    references: references.filter(
      ({ source }) => source === null || ids.has(source),
    ),
    total_objects: objects.length,
    total_references: references.length,
    offset: selection.offset,
    next_offset: end < objects.length ? end : null,
    truncated: page.length !== objects.length,
    limitations: [
      "Archive classes are never instantiated. Class names and serialized fields are observed; class-specific semantics are unknown.",
      "Conditional references serialized as UID 0 cannot be distinguished from ordinary nil references. Missing fields remain absent in the raw serialized value.",
      "Root selection selects the named $top entry; object pagination retains original indices and does not recursively expand references.",
    ],
  };
};
