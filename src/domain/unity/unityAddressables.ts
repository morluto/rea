import { z } from "zod";
import { constants as bufferConstants } from "node:buffer";
import { BinaryReader } from "../binaryContainer.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";

/** Format name carried by every catalog parse failure and recognized artifact. */
export const UNITY_ADDRESSABLES_FORMAT = "unity-addressables-catalog";

/** Little-endian int32 at offset zero of every binary content catalog. */
export const UNITY_ADDRESSABLES_BINARY_MAGIC = 0x0de38942;

/** Binary catalog versions with a layout checked against a built sample. */
export const UNITY_ADDRESSABLES_BINARY_VERSIONS = [2, 3] as const;

/** Magic, version and six section offsets precede every binary catalog body. */
export const UNITY_ADDRESSABLES_BINARY_HEADER_BYTES = 32;

type UnityAddressablesBinaryVersion =
  (typeof UNITY_ADDRESSABLES_BINARY_VERSIONS)[number];

/** Section offsets a binary catalog header declares, in header order. */
export interface UnityAddressablesBinarySections {
  readonly keys: number;
  readonly ids: number;
  readonly instanceProvider: number;
  readonly sceneProvider: number;
  readonly initObjects: number;
  readonly buildHash: number;
}

/**
 * What the leading bytes hold of a binary catalog header. Callers decide what
 * each state means for them: recognition, decoder selection or refusal.
 */
export type UnityAddressablesBinaryHeader =
  | { readonly state: "absent" }
  | { readonly state: "truncated" }
  | { readonly state: "unsupported-version"; readonly version: number }
  | {
      readonly state: "decoded";
      readonly version: UnityAddressablesBinaryVersion;
      readonly sections: UnityAddressablesBinarySections;
    };

const isBinaryVersion = (
  version: number,
): version is UnityAddressablesBinaryVersion =>
  (UNITY_ADDRESSABLES_BINARY_VERSIONS as readonly number[]).includes(version);

/** The one reader of the binary catalog header's magic, version and offsets. */
export const readUnityAddressablesBinaryHeader = (
  bytes: Buffer,
): UnityAddressablesBinaryHeader => {
  if (bytes.length < 4) return { state: "absent" };
  const header = new BinaryReader(bytes, true, UNITY_ADDRESSABLES_FORMAT);
  if (header.i32(0) !== UNITY_ADDRESSABLES_BINARY_MAGIC)
    return { state: "absent" };
  if (bytes.length < UNITY_ADDRESSABLES_BINARY_HEADER_BYTES)
    return { state: "truncated" };
  const version = header.i32(4);
  if (!isBinaryVersion(version))
    return { state: "unsupported-version", version };
  return {
    state: "decoded",
    version,
    sections: {
      keys: header.u32(8),
      ids: header.u32(12),
      instanceProvider: header.u32(16),
      sceneProvider: header.u32(20),
      initObjects: header.u32(24),
      buildHash: header.u32(28),
    },
  };
};

/** A complete binary catalog header with the magic and a decoded version. */
export const hasUnityAddressablesBinaryHeader = (prefix: Buffer): boolean =>
  readUnityAddressablesBinaryHeader(prefix).state === "decoded";

const count = z.number().int().nonnegative();
const rowIndex = count;

/** Defaults applied at the owning reader; omitted request fields stay omitted in Evidence. */
export const UNITY_ADDRESSABLES_BUDGET_DEFAULTS = {
  // Shipped catalogs are kilobytes to tens of megabytes.
  max_input_bytes: 256 * 1024 * 1024,
  max_report_bytes: 64 * 1024 * 1024,
} as const;

/** Actual single-buffer/string representability of the catalog bytes and the encoded report. */
export const UNITY_ADDRESSABLES_BUDGET_MAXIMA = {
  max_input_bytes: bufferConstants.MAX_LENGTH,
  max_report_bytes: bufferConstants.MAX_STRING_LENGTH,
} as const;

export type UnityAddressablesBudgets = {
  readonly [Key in keyof typeof UNITY_ADDRESSABLES_BUDGET_DEFAULTS]: number;
};

const budget = (
  parameter: keyof UnityAddressablesBudgets,
  description: string,
) =>
  z
    .int()
    .positive()
    .max(UNITY_ADDRESSABLES_BUDGET_MAXIMA[parameter])
    .exactOptional()
    .describe(
      `${description} Default ${String(UNITY_ADDRESSABLES_BUDGET_DEFAULTS[parameter])}. Positive safe integer, maximum ${String(UNITY_ADDRESSABLES_BUDGET_MAXIMA[parameter])} (runtime Buffer/string representability). Applies on the next inspection without restart.`,
    );

export const unityAddressablesBudgets = (
  selection: Partial<UnityAddressablesBudgets> = {},
): UnityAddressablesBudgets => ({
  max_input_bytes:
    selection.max_input_bytes ??
    UNITY_ADDRESSABLES_BUDGET_DEFAULTS.max_input_bytes,
  max_report_bytes:
    selection.max_report_bytes ??
    UNITY_ADDRESSABLES_BUDGET_DEFAULTS.max_report_bytes,
});

/** One explicit local catalog; detail selects delivery, never decoding coverage. */
export const inspectUnityAddressablesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Unity Addressables content catalog (catalog.json or catalog.bin)",
  ),
  detail: z
    .enum(["complete", "summary"])
    .default("summary")
    .describe(
      "summary (default) retains complete Evidence and returns identity and counts; complete returns every key, location and provider inline",
    ),
  hash_path: absoluteLocalPathStringSchema
    .optional()
    .describe(
      "Absolute path to the caller-selected catalog.hash file to record next to the catalog; its text is reported, not recomputed",
    ),
  max_input_bytes: budget(
    "max_input_bytes",
    "Stable catalog byte admission; does not raise the report budget.",
  ),
  max_report_bytes: budget(
    "max_report_bytes",
    "Complete encoded catalog report byte admission, including the hash file; independent of MCP response delivery.",
  ),
});

const artifactSchema = z.strictObject({
  path: z.string(),
  sha256: digestSchema,
  bytes: count,
});

/** Serialized key encodings shared by both catalog formats. */
export const UNITY_ADDRESSABLES_KEY_KINDS = [
  "string",
  "int32",
  "uint32",
  "uint16",
  "hash128",
  "type",
  "object",
] as const;

/** A lookup key and the locations it selects, in catalog order. */
export const unityAddressablesKeySchema = z.strictObject({
  kind: z.enum(UNITY_ADDRESSABLES_KEY_KINDS),
  /**
   * Text form; decimal for integers. Null for an object key, whose type is
   * reported instead, and for a binary string key stored as no object (an
   * empty or null string).
   */
  value: z.string().nullable(),
  /**
   * Serialized class name of an object key; null for other keys and for a
   * binary object key whose type record stores no class name.
   */
  type_name: z.string().nullable(),
  locations: z.array(rowIndex),
});

/** Asset bundle request options recorded for a bundle location. */
export const unityAddressablesBundleSchema = z.strictObject({
  kind: z.literal("asset-bundle"),
  /** Hash128 as 32 lowercase hexadecimal characters. */
  hash: z.string(),
  crc: z.number().int().min(0).max(0xffffffff),
  bundle_name: z.string().nullable(),
  bundle_size: count,
});

const locationDataSchema = z.union([
  unityAddressablesBundleSchema,
  z.strictObject({
    kind: z.literal("other"),
    /** Serialized class name, null when a binary type record stores none; the payload is not decoded. */
    type_name: z.string().nullable(),
  }),
]);

/** One resource location; row position is its stable index within this report. */
export const unityAddressablesLocationSchema = z.strictObject({
  /** Null only when a binary record stores no string (the writer's empty or null value). */
  primary_key: z.string().nullable(),
  /** InternalId after prefix expansion; runtime `{...}` placeholders stay unresolved. */
  internal_id: z.string().nullable(),
  provider_id: z.string().nullable(),
  resource_type: z.string().nullable(),
  /** Locations this one depends on, in serialized order. */
  dependencies: z.array(rowIndex),
  /** JSON catalogs name dependencies by key index; binary catalogs have none. */
  dependency_key: rowIndex.nullable(),
  dependency_hash: z.number().int(),
  data: locationDataSchema.nullable(),
  /** File offset of the binary location record; null for JSON entries. */
  offset: count.nullable(),
});

/** Provider construction data recorded in the catalog header. */
export const unityAddressablesProviderSchema = z.strictObject({
  role: z.enum(["instance", "scene", "resource"]),
  id: z.string().nullable(),
  type_name: z.string().nullable(),
  assembly: z.string().nullable(),
});

export const unityAddressablesHashFileSchema = z.strictObject({
  artifact: artifactSchema,
  /** File text with trailing whitespace removed; null when it is not printable ASCII. */
  text: z.string().nullable(),
});

export const unityAddressablesObjectSchema = z.strictObject({
  artifact: artifactSchema,
  format: z.enum(["json", "binary"]),
  /** Binary header version; JSON catalogs record none. */
  format_version: count.nullable(),
  locator_id: z.string().nullable(),
  build_result_hash: z.string().nullable(),
  /** key-locations: resolved through the JSON dependency key; location-records: read from binary arrays. */
  dependency_basis: z.enum(["key-locations", "location-records"]),
  providers: z.array(unityAddressablesProviderSchema),
  keys: z.array(unityAddressablesKeySchema),
  locations: z.array(unityAddressablesLocationSchema),
  hash_file: unityAddressablesHashFileSchema.nullable(),
  limitations: z.array(z.string()),
});

const validateCatalogFacts = (
  report: z.infer<typeof unityAddressablesObjectSchema>,
  context: z.RefinementCtx,
): void => {
  const json = report.format === "json";
  if (json !== (report.format_version === null))
    context.addIssue({
      code: "custom",
      path: ["format_version"],
      message: "Only binary catalogs record a format version.",
    });
  if (json !== (report.dependency_basis === "key-locations"))
    context.addIssue({
      code: "custom",
      path: ["dependency_basis"],
      message:
        "JSON dependencies resolve through keys; binary dependencies are location records.",
    });
  const locations = report.locations.length;
  report.keys.forEach((key, index) => {
    if (key.locations.some((location) => location >= locations))
      context.addIssue({
        code: "custom",
        path: ["keys", index, "locations"],
        message: "Key selects a location outside the retained locations.",
      });
    if (
      key.kind === "object"
        ? key.value !== null
        : key.value === null && (json || key.kind !== "string")
    )
      context.addIssue({
        code: "custom",
        path: ["keys", index, "value"],
        message:
          "Object keys have no text value; other keys have one, except a binary string stored as no object.",
      });
    if (key.kind !== "object" && key.type_name !== null)
      context.addIssue({
        code: "custom",
        path: ["keys", index, "type_name"],
        message: "Only object keys carry a type name.",
      });
  });
  report.locations.forEach((location, index) => {
    if (location.dependencies.some((dependency) => dependency >= locations))
      context.addIssue({
        code: "custom",
        path: ["locations", index, "dependencies"],
        message: "Dependency is outside the retained locations.",
      });
    if (json !== (location.offset === null))
      context.addIssue({
        code: "custom",
        path: ["locations", index, "offset"],
        message: "Exactly binary locations carry a record offset.",
      });
    if (
      location.dependency_key !== null &&
      (!json || location.dependency_key >= report.keys.length)
    )
      context.addIssue({
        code: "custom",
        path: ["locations", index, "dependency_key"],
        message:
          "Only JSON locations name a dependency key, and it must be a retained key.",
      });
    if (
      json &&
      location.dependency_key !== null &&
      JSON.stringify(location.dependencies) !==
        JSON.stringify(report.keys[location.dependency_key]?.locations)
    )
      context.addIssue({
        code: "custom",
        path: ["locations", index, "dependencies"],
        message:
          "JSON dependencies are exactly the dependency key's locations.",
      });
    if (
      json &&
      location.offset === null &&
      [
        location.primary_key,
        location.internal_id,
        location.provider_id,
      ].includes(null)
    )
      context.addIssue({
        code: "custom",
        path: ["locations", index],
        message:
          "JSON entries always name a primary key, internal id and provider.",
      });
    if (
      json &&
      location.dependency_key === null &&
      location.dependencies.length > 0
    )
      context.addIssue({
        code: "custom",
        path: ["locations", index, "dependencies"],
        message: "JSON dependencies require a dependency key.",
      });
  });
};

export const unityAddressablesSchema =
  unityAddressablesObjectSchema.superRefine(validateCatalogFacts);

export type InspectUnityAddressablesInput = z.infer<
  typeof inspectUnityAddressablesInputSchema
>;
export type UnityAddressablesProviderInput = Omit<
  InspectUnityAddressablesInput,
  "detail"
>;
export type UnityAddressables = z.infer<typeof unityAddressablesSchema>;
export type UnityAddressablesKey = z.infer<typeof unityAddressablesKeySchema>;
export type UnityAddressablesLocation = z.infer<
  typeof unityAddressablesLocationSchema
>;
export type UnityAddressablesProvider = z.infer<
  typeof unityAddressablesProviderSchema
>;
