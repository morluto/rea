import { z } from "zod";

import { coverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
} from "../parameterBudget.js";

/** Format identity for typed Squirrel parse failures. */
export const SQUIRREL_PACKAGE_FORMAT = "squirrel-package";

/**
 * Squirrel.Windows `Setup.exe` stores its bundle ZIP as the PE resource of
 * string type `DATA` with ID 131 (`IDR_UPDATE_ZIP` in the Setup stub).
 */
export const SQUIRREL_SETUP_RESOURCE = { type: "DATA", id: 131 } as const;

const uint = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Each per-call budget's schema bounds and omitted value. */
export const SQUIRREL_PACKAGE_BUDGETS = {
  max_file_bytes: {
    unit: "bytes",
    minimum: 16,
    // A PE's file offsets are 32-bit, so no Setup.exe outgrows this.
    maximum: 0xffffffff,
    // Read by range and hashed in one streaming pass; only metadata is retained.
    default_value: 1024 * 1024 * 1024,
  },
  max_entries: {
    unit: "count",
    minimum: 1,
    maximum: 262144,
    // An Electron app's unpacked resources/app/ can hold thousands of files.
    default_value: 16384,
  },
  max_package_bytes: {
    unit: "bytes",
    minimum: 16,
    maximum: 1024 * 1024 * 1024,
    // A package stored inside a Setup.exe bundle is expanded in memory once
    // to hash it and read its .nuspec.
    default_value: 512 * 1024 * 1024,
  },
  max_releases_bytes: {
    unit: "bytes",
    minimum: 1,
    maximum: 64 * 1024 * 1024,
    default_value: 4 * 1024 * 1024,
  },
} as const;
export type SquirrelPackageBudget = keyof typeof SQUIRREL_PACKAGE_BUDGETS;

/** The per-call control that stopped a read, from the schema's bounds. */
export const squirrelPackageBudgetLimit =
  parameterBudgetLimitFor<SquirrelPackageBudget>(SQUIRREL_PACKAGE_BUDGETS);

export const inspectSquirrelPackageInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a Squirrel.Windows Setup.exe, a -full or -delta .nupkg, or a RELEASES file",
  ),
  max_file_bytes: parameterBudgetSchema(
    SQUIRREL_PACKAGE_BUDGETS.max_file_bytes,
  ).describe(
    `Maximum total bytes to read from the selected file and every package file a RELEASES entry names, counted together; packages past that total are reported as not checked (default ${String(SQUIRREL_PACKAGE_BUDGETS.max_file_bytes.default_value)})`,
  ),
  max_entries: parameterBudgetSchema(
    SQUIRREL_PACKAGE_BUDGETS.max_entries,
  ).describe(
    "Maximum ZIP entries to inventory across the Setup bundle and every package it holds, counted together; exceeding the budget fails without partial success",
  ),
  max_package_bytes: parameterBudgetSchema(
    SQUIRREL_PACKAGE_BUDGETS.max_package_bytes,
  ).describe(
    "Maximum expanded bytes of one package stored inside a Setup.exe bundle; exceeding the budget fails without partial success",
  ),
  max_releases_bytes: parameterBudgetSchema(
    SQUIRREL_PACKAGE_BUDGETS.max_releases_bytes,
  ).describe(
    "Maximum bytes of a RELEASES file to decode; exceeding the budget fails without partial success",
  ),
});
export type InspectSquirrelPackageInput = z.infer<
  typeof inspectSquirrelPackageInputSchema
>;

export const SQUIRREL_BUNDLE_MEMBER_ROLES = [
  "update-exe",
  "releases",
  "full-package",
  "delta-package",
  "other",
] as const;
export type SquirrelBundleMemberRole =
  (typeof SQUIRREL_BUNDLE_MEMBER_ROLES)[number];

export const SQUIRREL_PACKAGE_KINDS = ["full", "delta", "unknown"] as const;
export type SquirrelPackageKind = (typeof SQUIRREL_PACKAGE_KINDS)[number];

/** Package kind from Squirrel's `-full.nupkg` / `-delta.nupkg` naming convention. */
export const squirrelPackageKind = (name: string): SquirrelPackageKind => {
  const lower = name.toLowerCase();
  if (lower.endsWith("-full.nupkg")) return "full";
  if (lower.endsWith("-delta.nupkg")) return "delta";
  return "unknown";
};

const baseName = (path: string): string => {
  const normalized = path.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
};

/** Role of one Setup bundle member, from its file name. */
export const squirrelBundleMemberRole = (
  path: string,
): SquirrelBundleMemberRole => {
  const name = baseName(path).toLowerCase();
  if (name === "update.exe") return "update-exe";
  if (name === "releases") return "releases";
  const kind = squirrelPackageKind(name);
  if (kind === "full") return "full-package";
  if (kind === "delta") return "delta-package";
  return "other";
};

export const SQUIRREL_DELTA_PART_KINDS = [
  "bsdiff",
  "zsdiff",
  "diff",
  "shasum",
] as const;
export type SquirrelDeltaPartKind = (typeof SQUIRREL_DELTA_PART_KINDS)[number];

/** Delta part kind and the app file it patches, from the part's suffix. */
export const squirrelDeltaPart = (
  path: string,
):
  | { readonly kind: SquirrelDeltaPartKind; readonly target: string }
  | undefined => {
  const lower = path.toLowerCase();
  for (const kind of SQUIRREL_DELTA_PART_KINDS)
    if (lower.endsWith(`.${kind}`) && lower.length > kind.length + 1)
      return { kind, target: path.slice(0, -(kind.length + 1)) };
  return undefined;
};

/**
 * App payload folders: Squirrel.Windows packs the app under `lib/net45/`;
 * Velopack, its successor, under `lib/app/`.
 */
export const SQUIRREL_APP_ROOTS = [
  { root: "lib/net45/", flavor: "squirrel" },
  { root: "lib/app/", flavor: "velopack" },
] as const;

export const squirrelFlavorSchema = z.enum(["squirrel", "velopack", "unknown"]);
export type SquirrelFlavor = z.infer<typeof squirrelFlavorSchema>;

const sha1Schema = z.string().regex(/^[0-9a-f]{40}$/u);

const bundleMemberSchema = z.strictObject({
  /** ZIP member name as stored in the bundle. */
  name: z.string().min(1),
  /** Name with separators normalized; drives the role. */
  path: z.string().min(1),
  uncompressed_size: uint.nullable(),
  compressed_size: uint.nullable(),
  role: z.enum(SQUIRREL_BUNDLE_MEMBER_ROLES),
  encrypted: z.boolean(),
});

const payloadSchema = z.strictObject({
  location: z.enum(["resource", "overlay"]),
  /** How the payload was found, in the terms of the PE structure that holds it. */
  found_by: z.string().min(1),
  offset: uint,
  bytes: uint,
  sha256: digestSchema,
  /**
   * `bundle`: a Squirrel bundle ZIP of Update.exe, RELEASES and packages.
   * `package`: one appended .nupkg, as a Velopack Setup.exe carries.
   */
  content: z.enum(["bundle", "package"]),
});

const releaseCheckSchema = z.strictObject({
  status: z.enum([
    "match",
    "sha1-mismatch",
    "size-mismatch",
    "missing",
    "not-checked",
  ]),
  /** The package file or bundle member compared, when one was found. */
  compared: z.string().min(1).nullable(),
  observed_sha1: sha1Schema.nullable(),
  observed_bytes: uint.nullable(),
  reason: z.string().min(1).nullable(),
});

const releaseEntrySchema = z.strictObject({
  line: z.number().int().positive(),
  sha1: sha1Schema,
  /** File name or URL as spelled in RELEASES. */
  filename: z.string().min(1),
  size: uint,
  kind: z.enum(SQUIRREL_PACKAGE_KINDS),
  /** Squirrel staged-rollout percentage from a trailing `# N%` comment. */
  staging_percentage: z.number().int().min(0).max(999).nullable(),
  check: releaseCheckSchema,
});

/** A package member, or a folder that several members share. */
const packageMemberSchema = z.strictObject({
  /** ZIP member name as stored; artifact inventory and extraction use it. */
  name: z.string().min(1),
  /** Name with separators normalized and leading `./` removed. */
  path: z.string().min(1),
});

const appFileSchema = packageMemberSchema.extend({
  uncompressed_size: uint.nullable(),
});

const packageSchema = z.strictObject({
  /** The selected file's path, or the bundle member name it was read from. */
  name: z.string().min(1),
  source: z.enum(["selected-file", "setup-bundle"]),
  sha1: sha1Schema,
  bytes: uint,
  kind: z.enum(SQUIRREL_PACKAGE_KINDS),
  flavor: squirrelFlavorSchema,
  identity: z
    .strictObject({
      id: z.string().min(1).nullable(),
      version: z.string().min(1).nullable(),
    })
    .nullable(),
  nuspec: z.string().min(1).nullable(),
  /** App payload folder in the package, or null when neither convention is present. */
  app_root: z.string().min(1).nullable(),
  app_files: z.array(appFileSchema),
  electron: z
    .strictObject({
      asar: packageMemberSchema.nullable(),
      app_directory: packageMemberSchema.nullable(),
      package_json: packageMemberSchema.nullable(),
    })
    .nullable(),
  delta_parts: z.array(
    packageMemberSchema.extend({
      kind: z.enum(SQUIRREL_DELTA_PART_KINDS),
      /** Normalized path of the app file the part patches. */
      target: z.string().min(1),
      uncompressed_size: uint.nullable(),
    }),
  ),
  entries: uint,
  coverage: coverageStatusSchema,
});

/** Observed Squirrel.Windows installer, package and RELEASES facts; nothing is run or applied. */
export const squirrelPackageSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: uint,
  }),
  kind: z.enum(["setup", "package", "releases"]),
  flavor: squirrelFlavorSchema,
  setup: z
    .strictObject({
      image_format: z.enum(["pe32", "pe32-plus"]),
      payload: payloadSchema.nullable(),
      members: z.array(bundleMemberSchema),
    })
    .nullable(),
  releases: z
    .strictObject({
      /** The RELEASES file path, or its bundle member name. */
      source: z.string().min(1),
      entries: z.array(releaseEntrySchema),
      malformed_lines: z.array(z.number().int().positive()),
    })
    .nullable(),
  packages: z.array(packageSchema),
  coverage: z.strictObject({
    status: coverageStatusSchema,
    entries: uint,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});

export type SquirrelPackage = z.infer<typeof squirrelPackageSchema>;
export type SquirrelPackageEntry = SquirrelPackage["packages"][number];
export type SquirrelReleaseEntry = NonNullable<
  SquirrelPackage["releases"]
>["entries"][number];

/** One RELEASES line as Squirrel's ReleaseEntry reads it, before any hash check. */
export type ParsedReleaseEntry = Omit<SquirrelReleaseEntry, "check">;

const ENTRY = /^([0-9a-fA-F]{40})\s+(\S+)\s+(\d+)\r*$/u;
const STAGING = /#\s+(\d{1,3})%$/u;

/**
 * Parse RELEASES text the way Squirrel's ReleaseEntry does: a trailing
 * `# N%` sets the staging percentage, other `#` comments and blank lines are
 * skipped, and every remaining line must be `SHA1 filename size`.
 */
export const parseSquirrelReleases = (
  text: string,
): {
  readonly entries: readonly ParsedReleaseEntry[];
  readonly malformedLines: readonly number[];
} => {
  const entries: ParsedReleaseEntry[] = [];
  const malformedLines: number[] = [];
  const lines = text.replace(/^﻿/u, "").split("\n");
  for (const [index, raw] of lines.entries()) {
    // Trailing CRs and the comment are cut by index: a regex that retries a
    // long CR or whitespace run at every position is quadratic.
    let end = raw.length;
    while (end > 0 && raw.charCodeAt(end - 1) === 0x0d) end -= 1;
    const line = raw.slice(0, end);
    const staging = STAGING.exec(line.trimEnd());
    const hash = line.indexOf("#");
    const content = (hash === -1 ? line : line.slice(0, hash)).trim();
    if (content === "") continue;
    const match = ENTRY.exec(content);
    const size = match === null ? undefined : Number(match[3]);
    if (match === null || size === undefined || !Number.isSafeInteger(size)) {
      malformedLines.push(index + 1);
      continue;
    }
    const filename = match[2] ?? "";
    entries.push({
      line: index + 1,
      sha1: (match[1] ?? "").toLowerCase(),
      filename,
      size,
      kind: squirrelPackageKind(filename),
      staging_percentage: staging === null ? null : Number(staging[1]),
    });
  }
  return { entries, malformedLines };
};

/**
 * App payload, Electron hand-off and delta facts derived from a package's
 * member paths. The first app root convention with a member selects the
 * flavor; Electron is reported from `resources/app.asar` or `resources/app/`.
 */
export const squirrelPackageLayout = (
  contents: readonly {
    readonly name: string;
    readonly path: string;
    readonly uncompressed_size: number | null;
  }[],
  kind: SquirrelPackageKind,
): Pick<
  SquirrelPackageEntry,
  "flavor" | "app_root" | "app_files" | "electron" | "delta_parts"
> => {
  // One pass lowercases each path and finds the first app root convention
  // any member uses; a second collects that root's facts.
  const lower = contents.map((member) => member.path.toLowerCase());
  const roots: readonly (typeof SQUIRREL_APP_ROOTS)[number][] =
    SQUIRREL_APP_ROOTS;
  let rootIndex = roots.length;
  for (const path of lower)
    for (let index = 0; index < rootIndex; index += 1)
      if (path.startsWith(roots[index]!.root)) rootIndex = index;
  const selected = roots[rootIndex];
  if (selected === undefined)
    return {
      flavor: "unknown",
      app_root: null,
      app_files: [],
      electron: null,
      delta_parts: [],
    };
  const { root, flavor } = selected;
  const appFiles: SquirrelPackageEntry["app_files"][number][] = [];
  const deltaParts: SquirrelPackageEntry["delta_parts"][number][] = [];
  type Member = z.infer<typeof packageMemberSchema>;
  let asar: Member | null = null;
  let packageJson: Member | null = null;
  let appDirectory: Member | null = null;
  for (const [index, member] of contents.entries()) {
    const path = lower[index]!;
    if (!path.startsWith(root)) continue;
    const stored = { name: member.name, path: member.path };
    appFiles.push({
      ...stored,
      uncompressed_size: member.uncompressed_size,
    });
    const relative = path.slice(root.length);
    if (asar === null && relative === "resources/app.asar") asar = stored;
    if (packageJson === null && relative === "resources/app/package.json")
      packageJson = stored;
    if (appDirectory === null && relative.startsWith("resources/app/")) {
      // Normalizing replaces separators one for one and drops only leading
      // characters, so both spellings end in the same number of characters.
      const below =
        member.path.length - (root.length + "resources/app/".length);
      appDirectory = {
        name: member.name.slice(0, member.name.length - below),
        path: member.path.slice(0, member.path.length - below),
      };
    }
    // Only a delta package's members are patch parts; a full package can
    // ship its own `.diff` or `.shasum` files.
    if (kind !== "delta") continue;
    const part = squirrelDeltaPart(member.path);
    if (part !== undefined)
      deltaParts.push({
        ...stored,
        kind: part.kind,
        target: part.target,
        uncompressed_size: member.uncompressed_size,
      });
  }
  return {
    flavor,
    app_root: root,
    app_files: appFiles,
    electron:
      asar === null && appDirectory === null
        ? null
        : { asar, app_directory: appDirectory, package_json: packageJson },
    delta_parts: deltaParts,
  };
};
