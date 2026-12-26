import { z } from "zod";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { coverageStatusSchema } from "../coverage.js";

/** Format identity for typed Samsung Tizen (.wgt) parse failures. */
export const TIZEN_PACKAGE_FORMAT = "tizen-package";
/** Format identity for typed LG webOS (.ipk) parse failures. */
export const WEBOS_PACKAGE_FORMAT = "webos-package";

const uint = z.number().int().min(0).max(0xffffffff);
const safeSize = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_TV_PACKAGE_FILE_BYTES = 536870912;
/** Hard ceiling on members inventoried in one package. */
export const MAX_TV_PACKAGE_ENTRIES = 65536;
/** Hard ceiling on decoded manifest bytes (config.xml / appinfo.json / control). */
export const MAX_TV_PACKAGE_MANIFEST_BYTES = 16 * 1024 * 1024;
/** Hard ceiling on decoded bytes hashed for one interesting member. */
export const MAX_TV_PACKAGE_MEMBER_BYTES = 16 * 1024 * 1024;
/** Maximum caller-selected retained path/link metadata allowance. */
export const MAX_TV_PACKAGE_METADATA_BYTES = 16 * 1024 * 1024;
/** Fixed ceiling on XML nodes a selected config.xml or signature XML may expand into. */
export const MAX_TV_PACKAGE_MANIFEST_XML_NODES = 1_048_576;
/** Fixed ceiling on JSON values a selected appinfo.json may expand into. */
export const MAX_TV_PACKAGE_MANIFEST_JSON_VALUES = 1_048_576;

/** Shared per-call budget bounds for Tizen .wgt and webOS .ipk inspection. */
export const TV_PACKAGE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: MAX_TV_PACKAGE_FILE_BYTES,
    default_value: 67108864,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: MAX_TV_PACKAGE_ENTRIES,
    default_value: 4096,
  },
  max_manifest_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_TV_PACKAGE_MANIFEST_BYTES,
    default_value: 1048576,
  },
  max_metadata_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_TV_PACKAGE_METADATA_BYTES,
    default_value: 1048576,
  },
  max_signature_reference_bytes: {
    unit: "bytes",
    minimum: 0,
    maximum: MAX_TV_PACKAGE_MANIFEST_BYTES,
    default_value: 1048576,
  },
  max_member_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: MAX_TV_PACKAGE_MEMBER_BYTES,
    default_value: 1048576,
  },
} as const;
export type TvPackageBudget = keyof typeof TV_PACKAGE_BUDGETS;

/** The per-call control that stopped a package read, from the schema's bounds. */
export const tvPackageBudgetLimit =
  parameterBudgetLimitFor<TvPackageBudget>(TV_PACKAGE_BUDGETS);

export const TV_MEMBER_KINDS = [
  "manifest",
  "signature",
  "javascript",
  "html",
  "css",
  "qml",
  "native_shared_library",
  "wasm",
  "executable",
  "shell_script",
  "nested_archive",
  "asset",
  "unknown",
] as const;
export type TvMemberKind = (typeof TV_MEMBER_KINDS)[number];

export const TV_INTERESTING_MEMBER_KINDS = [
  "javascript",
  "html",
  "qml",
  "native_shared_library",
  "wasm",
  "executable",
  "shell_script",
  "nested_archive",
] as const;
export type TvInterestingMemberKind =
  (typeof TV_INTERESTING_MEMBER_KINDS)[number];

export const isTvInterestingMemberKind = (
  kind: TvMemberKind,
): kind is TvInterestingMemberKind =>
  (TV_INTERESTING_MEMBER_KINDS as readonly string[]).includes(kind);

/** Logical archive path with unified separators and without a leading `./`. */
export const tvPackageLogicalPath = (name: string): string =>
  name.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");

/** Whether a member path tries to escape the archive root. */
export const tvPackagePathTraverses = (name: string): boolean => {
  const normalized = tvPackageLogicalPath(name);
  if (normalized.startsWith("/")) return true;
  if (/^[A-Za-z]:/u.test(normalized)) return true;
  return normalized.split("/").some((segment) => segment === "..");
};

/** Classify a package member from its logical path. */
export const tvPackagePathKind = (logicalPath: string): TvMemberKind => {
  const lower = logicalPath.toLowerCase();
  if (
    lower === "config.xml" ||
    lower === "tizen-manifest.xml" ||
    lower.endsWith("/appinfo.json") ||
    lower === "appinfo.json"
  ) {
    return "manifest";
  }
  if (lower === "author-signature.xml" || /^signature\d+\.xml$/u.test(lower)) {
    return "signature";
  }
  if (/\.(?:js|mjs|cjs)$/u.test(lower)) return "javascript";
  if (/\.(?:html|htm|xhtml)$/u.test(lower)) return "html";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".qml")) return "qml";
  if (lower.endsWith(".so") || /\.so\.\d+(?:\.\d+)*$/u.test(lower)) {
    return "native_shared_library";
  }
  if (lower.endsWith(".wasm")) return "wasm";
  if (/\.(?:sh|bash|ash)$/u.test(lower)) return "shell_script";
  if (/\.(?:zip|wgt|tpk|ipk|tar|gz|tgz|xz|zst)$/u.test(lower)) {
    return "nested_archive";
  }
  if (
    /\.(?:png|jpg|jpeg|gif|webp|svg|ico|ttf|otf|woff2?|mp3|mp4|json)$/u.test(
      lower,
    )
  ) {
    return "asset";
  }
  return "unknown";
};

/** Upgrade an unknown/asset member kind when magic bytes identify executable or archive code. */
export const tvMemberMagicKind = (
  bytes: Uint8Array,
  pathKind: TvMemberKind,
): TvMemberKind => {
  if (bytes.length >= 4) {
    if (
      bytes[0] === 0x7f &&
      bytes[1] === 0x45 &&
      bytes[2] === 0x4c &&
      bytes[3] === 0x46
    ) {
      return pathKind === "native_shared_library"
        ? "native_shared_library"
        : "executable";
    }
    if (
      bytes[0] === 0x00 &&
      bytes[1] === 0x61 &&
      bytes[2] === 0x73 &&
      bytes[3] === 0x6d
    ) {
      return "wasm";
    }
    if (
      bytes[0] === 0x50 &&
      bytes[1] === 0x4b &&
      (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
    ) {
      return "nested_archive";
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    return "shell_script";
  }
  return pathKind;
};

const packageInputFields = {
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to a local package file.",
  ),
  max_file_bytes: parameterBudgetSchema(
    TV_PACKAGE_BUDGETS.max_file_bytes,
  ).describe("Maximum package file bytes to read before refusing."),
  max_entries: parameterBudgetSchema(TV_PACKAGE_BUDGETS.max_entries).describe(
    "Maximum archive members to inventory before stopping.",
  ),
  max_manifest_bytes: parameterBudgetSchema(
    TV_PACKAGE_BUDGETS.max_manifest_bytes,
  ).describe("Maximum decoded bytes for each manifest or signature XML/JSON."),
  max_member_bytes: parameterBudgetSchema(
    TV_PACKAGE_BUDGETS.max_member_bytes,
  ).describe(
    "Maximum decoded bytes to read when hashing an interesting member.",
  ),
};

export const inspectTizenPackageInputSchema = z.strictObject({
  ...packageInputFields,
  max_signature_reference_bytes: parameterBudgetSchema(
    TV_PACKAGE_BUDGETS.max_signature_reference_bytes,
  ).describe(
    "Maximum estimated retained bytes for distinct signature URI strings and their set entries.",
  ),
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to a local Samsung Tizen .wgt package.",
  ),
});
export type InspectTizenPackageInput = z.infer<
  typeof inspectTizenPackageInputSchema
>;

export const inspectWebosPackageInputSchema = z.strictObject({
  ...packageInputFields,
  max_metadata_bytes: parameterBudgetSchema(
    TV_PACKAGE_BUDGETS.max_metadata_bytes,
  ).describe(
    "Maximum estimated UTF-8 JSON bytes of retained tar path and link text, counting repeated report occurrences across both archives.",
  ),
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to a local LG webOS .ipk package.",
  ),
});
export type InspectWebosPackageInput = z.infer<
  typeof inspectWebosPackageInputSchema
>;

const artifactHeaderSchema = z.strictObject({
  path: z.string(),
  bytes: uint,
  sha256: digestSchema,
});

const interestingMemberSchema = z.strictObject({
  path: z.string(),
  kind: z.enum(TV_INTERESTING_MEMBER_KINDS),
  bytes: safeSize.nullable(),
  sha256: digestSchema.nullable(),
});

export const tizenAccessOriginSchema = z.strictObject({
  origin: z.string(),
  subdomains: z.boolean().nullable(),
});

export const tizenMetadataEntrySchema = z.strictObject({
  key: z.string(),
  value: z.string(),
});

export const tizenAppControlSchema = z.strictObject({
  operation: z.string().nullable(),
  uri: z.string().nullable(),
  mime: z.string().nullable(),
  src: z.string().nullable(),
});

export const tizenConfigXmlSchema = z.strictObject({
  present: z.boolean(),
  path: z.string(),
  bytes: uint.nullable(),
  sha256: digestSchema.nullable(),
  well_formed: z.boolean(),
  widget_id: z.string().nullable(),
  widget_version: z.string().nullable(),
  name: z.string().nullable(),
  content_src: z.string().nullable(),
  content_src_present: z.boolean().nullable(),
  tizen_application: z
    .strictObject({
      id: z.string().nullable(),
      package: z.string().nullable(),
      required_version: z.string().nullable(),
    })
    .nullable(),
  privileges: z.array(z.string()),
  features: z.array(z.string()),
  access_origins: z.array(tizenAccessOriginSchema),
  metadata: z.array(tizenMetadataEntrySchema),
  app_controls: z.array(tizenAppControlSchema),
});

export const tizenPackageSchema = z.strictObject({
  artifact: artifactHeaderSchema,
  package_kind: z.literal("wgt"),
  config_xml: tizenConfigXmlSchema.nullable(),
  signatures: z.strictObject({
    author_signature_present: z.boolean().nullable(),
    distributor_signatures: z.array(z.string()),
    referenced_uris: z.array(z.string()),
    references_complete: z.boolean(),
    verified: z.literal(false),
  }),
  contents: z.array(
    z.strictObject({
      path: z.string(),
      bytes: safeSize,
      compressed_bytes: safeSize,
      kind: z.enum(TV_MEMBER_KINDS),
      encrypted: z.boolean(),
    }),
  ),
  interesting_members: z.array(interestingMemberSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
    total_entries: uint,
    truncated: z.boolean(),
    examined_manifest_bytes: safeSize,
    encrypted_entries: uint,
    unreadable_entries: uint,
    limitations: z.array(z.string()),
  }),
});
export type TizenPackage = z.infer<typeof tizenPackageSchema>;

export const webosAppInfoSchema = z.strictObject({
  present: z.boolean(),
  path: z.string(),
  bytes: uint.nullable(),
  sha256: digestSchema.nullable(),
  well_formed: z.boolean(),
  id: z.string().nullable(),
  version: z.string().nullable(),
  vendor: z.string().nullable(),
  type: z.string().nullable(),
  main: z.string().nullable(),
  main_present: z.boolean().nullable(),
  title: z.string().nullable(),
  required_permissions: z.array(z.string()),
  services: z.array(z.string()),
});

export const webosPackageSchema = z.strictObject({
  artifact: artifactHeaderSchema,
  package_kind: z.literal("ipk"),
  ar_members: z.array(
    z.strictObject({
      name: z.string(),
      bytes: uint,
      role: z.enum(["debian-binary", "control", "data", "unknown"]),
    }),
  ),
  control: z
    .strictObject({
      present: z.boolean(),
      path: z.string(),
      package: z.string().nullable(),
      version: z.string().nullable(),
      architecture: z.string().nullable(),
      maintainer: z.string().nullable(),
      description: z.string().nullable(),
    })
    .nullable(),
  appinfo: webosAppInfoSchema.nullable(),
  contents: z.array(
    z.strictObject({
      path: z.string(),
      bytes: safeSize,
      kind: z.enum(TV_MEMBER_KINDS),
      link_target: z.string().nullable(),
    }),
  ),
  interesting_members: z.array(interestingMemberSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
    total_entries: uint.nullable(),
    truncated: z.boolean(),
    examined_manifest_bytes: uint,
    unreadable_entries: uint,
    limitations: z.array(z.string()),
  }),
});
export type WebosPackage = z.infer<typeof webosPackageSchema>;
