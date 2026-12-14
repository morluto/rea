import { z } from "zod";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { coverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";

/** Format identity for typed Python wheel parse failures. */
export const PYTHON_WHEEL_FORMAT = "python-wheel";

const uint = z.number().int().min(0).max(0xffffffff);

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_INSPECT_PYTHON_WHEEL_FILE_BYTES = 536870912;
/** Hard ceiling on ZIP members inventoried in one wheel. */
export const MAX_INSPECT_PYTHON_WHEEL_ENTRIES = 65536;
/** Hard ceiling on decoded bytes of one .dist-info metadata member. */
export const MAX_INSPECT_PYTHON_WHEEL_METADATA_BYTES = 16 * 1024 * 1024;
/** Hard ceiling on expanded member bytes hashed against RECORD in one call. */
export const MAX_INSPECT_PYTHON_WHEEL_VERIFIED_BYTES = 0xffffffff;

/** Each per-call budget's schema bounds and omitted value. */
export const PYTHON_WHEEL_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_INSPECT_PYTHON_WHEEL_FILE_BYTES,
    // The ZIP is read by range and hashed in one streaming pass; only the
    // directory and the .dist-info metadata members are retained.
    default_value: 256 * 1024 * 1024,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_INSPECT_PYTHON_WHEEL_ENTRIES,
    default_value: 4096,
  },
  max_metadata_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_INSPECT_PYTHON_WHEEL_METADATA_BYTES,
    // RECORD carries one row per member, so it outgrows the other members.
    default_value: 4 * 1024 * 1024,
  },
  max_verified_bytes: {
    unit: "bytes",
    // Zero selects the inventory and metadata without hashing any member.
    minimum: 0,
    maximum: MAX_INSPECT_PYTHON_WHEEL_VERIFIED_BYTES,
    // Members are hashed as a stream, so this bounds time, not memory.
    default_value: 512 * 1024 * 1024,
  },
} as const;
export type PythonWheelBudget = keyof typeof PYTHON_WHEEL_BUDGETS;

/** The per-call control that stopped a wheel read, from the schema's bounds. */
export const pythonWheelBudgetLimit =
  parameterBudgetLimitFor<PythonWheelBudget>(PYTHON_WHEEL_BUDGETS);

/** Path-derived member roles; what an installer or interpreter loads is not observed. */
export const PYTHON_WHEEL_ENTRY_ROLES = [
  "dist-info",
  "data",
  "python-source",
  "python-bytecode",
  "native-extension",
  "other",
] as const;
export type PythonWheelEntryRole = (typeof PYTHON_WHEEL_ENTRY_ROLES)[number];

/**
 * How one member compares with its RECORD row. `verified` is the only state
 * in which the member's bytes were hashed and matched the recorded digest.
 */
export const PYTHON_WHEEL_RECORD_STATES = [
  "verified",
  "hash-mismatch",
  "size-mismatch",
  "no-hash",
  "unsupported-algorithm",
  "not-listed",
  "record-signature",
  "not-verified",
] as const;
export type PythonWheelRecordState =
  (typeof PYTHON_WHEEL_RECORD_STATES)[number];

/** Digest algorithms RECORD may name that this reader checks. */
export const PYTHON_WHEEL_RECORD_ALGORITHMS = [
  "sha256",
  "sha384",
  "sha512",
] as const;
export type PythonWheelRecordAlgorithm =
  (typeof PYTHON_WHEEL_RECORD_ALGORITHMS)[number];

/** Logical ZIP path with unified separators and without a leading `./`. */
export const pythonWheelLogicalPath = (name: string): string =>
  name.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");

const NATIVE_EXTENSION = /\.(?:so|pyd|dylib|dll)$/u;
// A versioned shared object such as `libdemo.so.1.2` bundled by a repair tool.
const VERSIONED_SHARED_OBJECT = /\.so(?:\.\d+)+$/u;

/** Naming convention for one logical member path. */
export const pythonWheelEntryRole = (path: string): PythonWheelEntryRole => {
  const slash = path.indexOf("/");
  const head = slash === -1 ? "" : path.slice(0, slash);
  if (head.endsWith(".dist-info")) return "dist-info";
  const lower = path.toLowerCase();
  if (NATIVE_EXTENSION.test(lower) || VERSIONED_SHARED_OBJECT.test(lower))
    return "native-extension";
  if (lower.endsWith(".py") || lower.endsWith(".pyi")) return "python-source";
  if (lower.endsWith(".pyc")) return "python-bytecode";
  if (head.endsWith(".data")) return "data";
  return "other";
};

export interface PythonWheelFilename {
  readonly distribution: string;
  readonly version: string;
  readonly build: string | null;
  readonly python_tags: string[];
  readonly abi_tags: string[];
  readonly platform_tags: string[];
}

/**
 * Read the name components of the binary distribution format:
 * `{distribution}-{version}(-{build})?-{python}-{abi}-{platform}.whl`.
 * Undefined when the final path component does not have that shape.
 */
export const parsePythonWheelFilename = (
  path: string,
): PythonWheelFilename | undefined => {
  const base = path.slice(
    Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1,
  );
  if (!base.toLowerCase().endsWith(".whl")) return undefined;
  const parts = base.slice(0, -4).split("-");
  if (parts.length !== 5 && parts.length !== 6) return undefined;
  if (parts.some((part) => part === "")) return undefined;
  const build = parts.length === 6 ? parts[2]! : null;
  // A build tag starts with a digit; anything else is another name shape.
  if (build !== null && !/^\d/u.test(build)) return undefined;
  const [python, abi, platform] = parts.slice(-3) as [string, string, string];
  const tagSet = (compressed: string): string[] | undefined => {
    const tags = compressed.split(".");
    return tags.some((tag) => tag === "") ? undefined : tags;
  };
  const pythonTags = tagSet(python);
  const abiTags = tagSet(abi);
  const platformTags = tagSet(platform);
  if (
    pythonTags === undefined ||
    abiTags === undefined ||
    platformTags === undefined
  )
    return undefined;
  return {
    distribution: parts[0]!,
    version: parts[1]!,
    build,
    python_tags: pythonTags,
    abi_tags: abiTags,
    platform_tags: platformTags,
  };
};

/** Every `python-abi-platform` tag a compressed filename tag set expands to. */
export const expandPythonWheelFilenameTags = (
  filename: Pick<
    PythonWheelFilename,
    "python_tags" | "abi_tags" | "platform_tags"
  >,
): string[] =>
  filename.python_tags.flatMap((python) =>
    filename.abi_tags.flatMap((abi) =>
      filename.platform_tags.map((platform) => `${python}-${abi}-${platform}`),
    ),
  );

/** Complete bounded inspection of one Python wheel ZIP. */
export const inspectPythonWheelInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Python wheel (.whl)",
  ),
  max_file_bytes: parameterBudgetSchema(
    PYTHON_WHEEL_BUDGETS.max_file_bytes,
  ).describe(
    `Maximum stable artifact bytes to read (default ${String(PYTHON_WHEEL_BUDGETS.max_file_bytes.default_value)})`,
  ),
  max_entries: parameterBudgetSchema(PYTHON_WHEEL_BUDGETS.max_entries).describe(
    "Maximum ZIP entries to inventory; exceeding the budget fails without partial success",
  ),
  max_metadata_bytes: parameterBudgetSchema(
    PYTHON_WHEEL_BUDGETS.max_metadata_bytes,
  ).describe(
    "Maximum expanded bytes to decode for each of METADATA, WHEEL, entry_points.txt and RECORD; exceeding the budget fails without partial success",
  ),
  max_verified_bytes: parameterBudgetSchema(
    PYTHON_WHEEL_BUDGETS.max_verified_bytes,
  ).describe(
    "Maximum total expanded member bytes to hash against RECORD; members past the budget are reported as not-verified with partial coverage, and 0 skips hashing",
  ),
});

const text = z.string().min(1);
const nullableText = text.nullable();

const memberSourceSchema = z.strictObject({
  path: text,
  bytes: uint,
});

const contentSchema = z.strictObject({
  /** ZIP member name as stored in the archive. */
  name: text,
  /** Name with separators normalized and leading `./` removed; drives role. A RECORD row matches `name` or `path`. */
  path: text,
  uncompressed_size: z.number().int().nonnegative().nullable(),
  compressed_size: z.number().int().nonnegative().nullable(),
  role: z.enum(PYTHON_WHEEL_ENTRY_ROLES),
  encrypted: z.boolean(),
  record: z.enum(PYTHON_WHEEL_RECORD_STATES),
});

const recordStateCount = z.number().int().nonnegative();

/** Observed wheel metadata, RECORD comparison and ZIP inventory; unknowns stay null. */
export const pythonWheelSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  filename: z
    .strictObject({
      distribution: text,
      version: text,
      build: nullableText,
      python_tags: z.array(text).min(1),
      abi_tags: z.array(text).min(1),
      platform_tags: z.array(text).min(1),
    })
    .nullable()
    .describe(
      "Components of the selected file's name; null when it is not a wheel filename",
    ),
  dist_info: nullableText.describe(
    "The single .dist-info directory; null when none or more than one is present",
  ),
  metadata: z
    .strictObject({
      source: memberSourceSchema,
      metadata_version: nullableText,
      name: nullableText,
      version: nullableText,
      summary: nullableText,
      requires_python: nullableText,
      license: nullableText,
      license_expression: nullableText,
      requires_dist: z.array(text),
      provides_extra: z.array(text),
    })
    .nullable(),
  wheel: z
    .strictObject({
      source: memberSourceSchema,
      wheel_version: nullableText,
      generator: nullableText,
      root_is_purelib: z.boolean().nullable(),
      build: nullableText,
      tags: z.array(text),
    })
    .nullable(),
  entry_points: z.array(
    z.strictObject({
      group: text,
      name: text,
      value: z.string(),
    }),
  ),
  record: z
    .strictObject({
      source: memberSourceSchema,
      rows: recordStateCount,
      /** RECORD paths that name no file member of the archive. */
      rows_without_member: z.array(text),
      /** Further rows naming no member, past the max_entries bound on the list. */
      rows_without_member_omitted: recordStateCount,
      signature_members: z
        .array(text)
        .describe("RECORD.jws or RECORD.p7s members present; not verified"),
    })
    .nullable(),
  record_states: z
    .strictObject({
      verified: recordStateCount,
      hash_mismatch: recordStateCount,
      size_mismatch: recordStateCount,
      no_hash: recordStateCount,
      unsupported_algorithm: recordStateCount,
      not_listed: recordStateCount,
      record_signature: recordStateCount,
      not_verified: recordStateCount,
    })
    .describe("Members counted by their contents[].record state"),
  top_level: z
    .array(text)
    .describe(
      "Distinct first path components outside .dist-info and .data, as stored",
    ),
  contents: z.array(contentSchema),
  coverage: z.strictObject({
    // Unknown when the central directory leaves member-region bytes
    // unaccounted for; partial when max_verified_bytes stopped hashing.
    status: coverageStatusSchema,
    entries: uint,
    examined_metadata_bytes: uint,
    verified_bytes: z.number().int().nonnegative(),
  }),
  limitations: z.array(text).min(1),
});

export type PythonWheel = z.infer<typeof pythonWheelSchema>;
export type InspectPythonWheelInput = z.infer<
  typeof inspectPythonWheelInputSchema
>;
