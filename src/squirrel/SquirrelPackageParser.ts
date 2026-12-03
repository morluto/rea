import { createHash } from "node:crypto";

import { ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";

import {
  bufferByteSource,
  type ByteSource,
  type PrefixedByteSource,
} from "../domain/byteSource.js";
import { joinCoverageStatus, type CoverageStatus } from "../domain/coverage.js";
import {
  NUGET_NUPKG_BUDGETS,
  nugetNupkgLogicalPath,
} from "../domain/nuget/nupkg.js";
import {
  decodeLimit,
  ParseFailureError,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import {
  SQUIRREL_PACKAGE_FORMAT,
  parseSquirrelReleases,
  squirrelBundleMemberRole,
  squirrelPackageKind,
  squirrelPackageLayout,
  type InspectSquirrelPackageInput,
  type ParsedReleaseEntry,
  type SquirrelFlavor,
  type SquirrelPackage,
  type SquirrelPackageEntry,
  type SquirrelReleaseEntry,
} from "../domain/squirrel/squirrelPackage.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import {
  locateSquirrelSetupPayload,
  SQUIRREL_SETUP_LIMITATIONS,
} from "../domain/squirrel/squirrelSetupPayload.js";
import { accountZipMemberRegion } from "../domain/zip/zipMemberRegion.js";
import { parseNugetNupkg } from "../nuget/NugetNupkgParser.js";
import {
  assertArtifactReadActive,
  ByteSourceZipReader,
  isZipFileEntry,
  readBoundedZipMember,
  throwZipPackageFailure,
  zipDirectoryRecords,
  zipEntryPath,
  zipListingCoverage,
  zipLocalRecord,
  zipMemberSize,
  ZIP_READER_OPTIONS,
} from "../resources/index.js";

/** Limitation wording owned by the parser; tests assert delivery through these. */
export const SQUIRREL_LIMITATIONS = {
  base: "This workflow reads Squirrel.Windows installers, packages and RELEASES files without running Setup.exe or Update.exe, applying delta packages, or contacting an update feed.",
  releasesNotChecked:
    "RELEASES entries that name a URL or a path outside the RELEASES directory are listed and not checked.",
  encryptedMember: (name: string) =>
    `Bundle member ${JSON.stringify(name)} is encrypted and was not read.`,
  deltaNotApplied:
    "Delta parts are listed with the app file each one patches; they are not applied and the files they produce are unknown.",
} as const;

const SHA1_CHUNK_BYTES = 1024 * 1024;

/** What a caller-supplied lookup found for a package file a RELEASES entry names. */
export type SquirrelSiblingObservation =
  | {
      readonly status: "found";
      readonly path: string;
      readonly sha1: string;
      readonly bytes: number;
    }
  | { readonly status: "missing"; readonly path: string }
  | {
      readonly status: "not-checked";
      readonly path: string;
      readonly reason: string;
    };

export interface SquirrelPackageContext {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly input: InspectSquirrelPackageInput;
  readonly signal?: AbortSignal;
  /** Hash a package file beside the selected RELEASES file. */
  readonly observeSibling: (
    filename: string,
  ) => Promise<SquirrelSiblingObservation>;
}

/** A contiguous range of an admitted source, served as its own source. */
const windowSource = (
  source: ByteSource,
  offset: number,
  bytes: number,
): PrefixedByteSource => {
  const readRange = (at: number, length: number) => {
    const clamped = Math.max(0, Math.min(length, bytes - at));
    return clamped === 0
      ? Promise.resolve(Buffer.alloc(0))
      : source.readRange(offset + at, clamped);
  };
  return {
    size: bytes,
    // The prefix is filled on first use by callers that need it.
    prefix: Buffer.alloc(0),
    readRange,
  };
};

const withPrefix = async (
  source: PrefixedByteSource,
  bytes = 4,
): Promise<PrefixedByteSource> => ({
  ...source,
  prefix: await source.readRange(0, Math.min(bytes, source.size)),
});

/** SHA-1 of a whole source, read in bounded chunks. */
const sourceSha1 = async (
  source: ByteSource,
  signal?: AbortSignal,
): Promise<string> => {
  const hash = createHash("sha1");
  for (let at = 0; at < source.size; at += SHA1_CHUNK_BYTES) {
    assertArtifactReadActive(signal);
    const chunk = await source.readRange(
      at,
      Math.min(SHA1_CHUNK_BYTES, source.size - at),
    );
    hash.update(chunk);
  }
  return hash.digest("hex");
};

const sha1Of = (bytes: Uint8Array): string =>
  createHash("sha1").update(bytes).digest("hex");

const sha256Of = async (
  source: ByteSource,
  signal?: AbortSignal,
): Promise<string> => {
  const hash = createHash("sha256");
  for (let at = 0; at < source.size; at += SHA1_CHUNK_BYTES) {
    assertArtifactReadActive(signal);
    hash.update(
      await source.readRange(at, Math.min(SHA1_CHUNK_BYTES, source.size - at)),
    );
  }
  return hash.digest("hex");
};

const wrapZipFailure = (cause: unknown, compressionMethod?: number): never =>
  throwZipPackageFailure(
    cause,
    SQUIRREL_PACKAGE_FORMAT,
    "Squirrel bundle",
    compressionMethod,
  );

/** Decode one NuGet package source into the Squirrel package facts it carries. */
const readPackage = async (
  source: PrefixedByteSource,
  name: string,
  origin: SquirrelPackageEntry["source"],
  sha1: string,
  context: SquirrelPackageContext,
  limitations: string[],
): Promise<SquirrelPackageEntry> => {
  const nuget = await parseNugetNupkg(
    source,
    {
      path: context.artifact.path,
      sha256: "0".repeat(64),
      bytes: source.size,
    },
    {
      path: context.artifact.path,
      max_file_bytes: source.size,
      max_entries: context.input.max_entries,
      max_nuspec_bytes: NUGET_NUPKG_BUDGETS.max_nuspec_bytes.default_value,
    },
    context.signal,
  );
  const kind = squirrelPackageKind(name);
  for (const limitation of nuget.limitations)
    if (!limitations.includes(limitation)) limitations.push(limitation);
  const layout = squirrelPackageLayout(nuget.contents, kind);
  return {
    name,
    source: origin,
    sha1,
    bytes: source.size,
    kind,
    ...layout,
    identity:
      nuget.identity === null
        ? null
        : { id: nuget.identity.id, version: nuget.identity.version },
    nuspec: nuget.nuspec?.path ?? null,
    entries: nuget.contents.length,
    coverage: nuget.coverage.status,
  };
};

const checkRelease = (
  entry: ParsedReleaseEntry,
  observed: SquirrelSiblingObservation,
): SquirrelReleaseEntry => {
  if (observed.status !== "found")
    return {
      ...entry,
      check: {
        status: observed.status,
        compared: observed.status === "missing" ? null : observed.path,
        observed_sha1: null,
        observed_bytes: null,
        reason:
          observed.status === "not-checked"
            ? observed.reason
            : `No package file ${JSON.stringify(observed.path)} is present.`,
      },
    };
  const status =
    observed.sha1 !== entry.sha1
      ? "sha1-mismatch"
      : observed.bytes !== entry.size
        ? "size-mismatch"
        : "match";
  return {
    ...entry,
    check: {
      status,
      compared: observed.path,
      observed_sha1: observed.sha1,
      observed_bytes: observed.bytes,
      reason: null,
    },
  };
};

const decodeReleases = (bytes: Uint8Array, label: string): string => {
  try {
    return decodeStrictUtf8(bytes, "strip-signature");
  } catch (cause: unknown) {
    throw unrecognizedInput(
      SQUIRREL_PACKAGE_FORMAT,
      `${label} is not UTF-8 text.`,
      { cause },
    );
  }
};

const releasesTooLarge = (maximum: number, required: number) =>
  decodeLimit(
    SQUIRREL_PACKAGE_FORMAT,
    `RELEASES text needs ${String(required)} bytes, above the ${String(maximum)}-byte budget.`,
    { name: "max_releases_bytes", maximum, required },
  );

/** Only a bare file name can name a package beside RELEASES. */
const isLocalReleaseName = (filename: string): boolean =>
  !/[/\\:]/u.test(filename) && filename !== "." && filename !== "..";

const flavorOf = (
  packages: readonly SquirrelPackageEntry[],
  fallback: SquirrelFlavor = "unknown",
): SquirrelFlavor =>
  packages.find((entry) => entry.flavor !== "unknown")?.flavor ?? fallback;

const coverageOf = (
  first: CoverageStatus,
  ...rest: readonly CoverageStatus[]
): CoverageStatus => joinCoverageStatus([first, ...rest]);

const finishLimitations = (
  limitations: string[],
  packages: readonly SquirrelPackageEntry[],
): string[] => {
  if (packages.some((entry) => entry.delta_parts.length > 0))
    limitations.push(SQUIRREL_LIMITATIONS.deltaNotApplied);
  return limitations;
};

const parseReleasesFile = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const maximum = context.input.max_releases_bytes;
  if (source.size > maximum) throw releasesTooLarge(maximum, source.size);
  const text = decodeReleases(
    await source.readRange(0, source.size),
    "Selected file",
  );
  const parsed = parseSquirrelReleases(text);
  if (parsed.entries.length === 0)
    throw unrecognizedInput(
      SQUIRREL_PACKAGE_FORMAT,
      "Selected file is not a Squirrel Setup.exe, .nupkg or RELEASES file: it holds no `SHA1 filename size` entry.",
    );
  const limitations: string[] = [SQUIRREL_LIMITATIONS.base];
  const entries: SquirrelReleaseEntry[] = [];
  let skipped = false;
  for (const entry of parsed.entries) {
    assertArtifactReadActive(context.signal);
    if (!isLocalReleaseName(entry.filename)) {
      skipped = true;
      entries.push(
        checkRelease(entry, {
          status: "not-checked",
          path: entry.filename,
          reason:
            "The entry names a URL or a path outside the RELEASES directory.",
        }),
      );
      continue;
    }
    entries.push(
      checkRelease(entry, await context.observeSibling(entry.filename)),
    );
  }
  if (skipped) limitations.push(SQUIRREL_LIMITATIONS.releasesNotChecked);
  if (parsed.malformedLines.length > 0)
    limitations.push(
      `${String(parsed.malformedLines.length)} RELEASES line(s) are not \`SHA1 filename size\` entries; Squirrel refuses such a file.`,
    );
  const name = context.artifact.path.replaceAll("\\", "/");
  const base = name.slice(name.lastIndexOf("/") + 1);
  return {
    artifact: context.artifact,
    kind: "releases",
    // Velopack writes channel-suffixed RELEASES-<channel> files.
    flavor: /^releases-.+/iu.test(base) ? "velopack" : "unknown",
    setup: null,
    releases: {
      source: context.artifact.path,
      entries,
      malformed_lines: [...parsed.malformedLines],
    },
    packages: [],
    coverage: {
      status:
        parsed.malformedLines.length > 0 ||
        entries.some((entry) => entry.check.status === "not-checked")
          ? "partial"
          : "complete",
      entries: entries.length,
    },
    limitations,
  };
};

const parsePackageFile = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const limitations: string[] = [SQUIRREL_LIMITATIONS.base];
  const entry = await readPackage(
    source,
    context.artifact.path,
    "selected-file",
    await sourceSha1(source, context.signal),
    context,
    limitations,
  );
  return {
    artifact: context.artifact,
    kind: "package",
    flavor: entry.flavor,
    setup: null,
    releases: null,
    packages: [entry],
    coverage: { status: entry.coverage, entries: entry.entries },
    limitations: finishLimitations(limitations, [entry]),
  };
};

/** Central-directory listing of one ZIP source under the entry budget. */
const listZip = async (
  reader: ZipReader<undefined>,
  source: ByteSource,
  maximum: number,
  signal: AbortSignal | undefined,
): Promise<{
  entries: Entry[];
  coverage: ReturnType<typeof zipListingCoverage>;
}> => {
  const entries: Entry[] = [];
  try {
    for await (const { entry, declaredEntries } of zipDirectoryRecords(
      reader,
    )) {
      assertArtifactReadActive(signal);
      if (entries.length >= maximum)
        throw decodeLimit(
          SQUIRREL_PACKAGE_FORMAT,
          `Squirrel bundle ZIP declares ${String(declaredEntries)} entries, above the ${String(maximum)}-entry budget.`,
          { name: "max_entries", maximum, required: declaredEntries },
        );
      entries.push(entry);
    }
  } catch (cause: unknown) {
    return wrapZipFailure(cause);
  }
  const directoryOffset = reader.directoryOffset;
  const coverage = zipListingCoverage(
    directoryOffset === undefined
      ? undefined
      : await accountZipMemberRegion(
          entries.map(zipLocalRecord),
          directoryOffset,
          (at, length) => source.readRange(at, length),
        ),
  );
  return { entries, coverage };
};

const readMember = async (
  entry: FileEntry,
  maximum: number,
  name: "max_package_bytes" | "max_releases_bytes",
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  const exceeded = (required?: number) =>
    decodeLimit(
      SQUIRREL_PACKAGE_FORMAT,
      `Bundle member ${JSON.stringify(entry.filename)} expands past the ${String(maximum)}-byte budget.`,
      { name, maximum, ...(required === undefined ? {} : { required }) },
    );
  try {
    return await readBoundedZipMember(entry, signal, maximum, exceeded);
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError) throw cause;
    return wrapZipFailure(cause, entry.compressionMethod);
  }
};

const parseSetup = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const limitations: string[] = [SQUIRREL_LIMITATIONS.base];
  const {
    imageFormat,
    payload,
    limitations: located,
  } = await locateSquirrelSetupPayload(source);
  limitations.push(...located);
  if (payload === undefined) {
    limitations.push(SQUIRREL_SETUP_LIMITATIONS.noPayload);
    return {
      artifact: context.artifact,
      kind: "setup",
      flavor: "unknown",
      setup: { image_format: imageFormat, payload: null, members: [] },
      releases: null,
      packages: [],
      coverage: { status: "unknown", entries: 0 },
      limitations,
    };
  }
  const bundle = await withPrefix(
    windowSource(source, payload.offset, payload.bytes),
  );
  const payloadSha256 = await sha256Of(bundle, context.signal);
  const reader = new ZipReader(
    new ByteSourceZipReader(bundle, context.artifact.path),
    ZIP_READER_OPTIONS,
  );
  try {
    const listing = await listZip(
      reader,
      bundle,
      context.input.max_entries,
      context.signal,
    );
    limitations.push(...listing.coverage.limitations);
    const files = listing.entries.flatMap((entry) =>
      isZipFileEntry(entry) && nugetNupkgLogicalPath(zipEntryPath(entry)) !== ""
        ? [
            {
              entry,
              name: zipEntryPath(entry),
              path: nugetNupkgLogicalPath(zipEntryPath(entry)),
            },
          ]
        : [],
    );
    // A root .nuspec makes the payload itself one package, as Velopack appends it.
    const isPackage = files.some(
      (file) =>
        !file.path.includes("/") && file.path.toLowerCase().endsWith(".nuspec"),
    );
    const payloadFacts = {
      location: payload.location,
      found_by: payload.foundBy,
      offset: payload.offset,
      bytes: payload.bytes,
      sha256: payloadSha256,
      content: isPackage ? ("package" as const) : ("bundle" as const),
    };
    if (isPackage) {
      const entry = await readPackage(
        bundle,
        `${context.artifact.path}#${payload.location}`,
        "setup-bundle",
        await sourceSha1(bundle, context.signal),
        context,
        limitations,
      );
      return {
        artifact: context.artifact,
        kind: "setup",
        flavor: entry.flavor,
        setup: {
          image_format: imageFormat,
          payload: payloadFacts,
          members: [],
        },
        releases: null,
        packages: [entry],
        coverage: {
          status: coverageOf(listing.coverage.status, entry.coverage),
          entries: entry.entries,
        },
        limitations: finishLimitations(limitations, [entry]),
      };
    }
    const members = files.map(({ entry, name, path }) => ({
      name,
      path,
      uncompressed_size: zipMemberSize(entry.uncompressedSize),
      compressed_size: zipMemberSize(entry.compressedSize),
      role: squirrelBundleMemberRole(path),
      encrypted: entry.encrypted === true,
    }));
    const packages: SquirrelPackageEntry[] = [];
    const observed = new Map<string, SquirrelSiblingObservation>();
    let releasesMember: (typeof files)[number] | undefined;
    for (const [index, file] of files.entries()) {
      const role = members[index]?.role;
      if (role === "releases") releasesMember ??= file;
      if (role !== "full-package" && role !== "delta-package") continue;
      if (file.entry.encrypted) {
        limitations.push(SQUIRREL_LIMITATIONS.encryptedMember(file.name));
        continue;
      }
      const bytes = await readMember(
        file.entry,
        context.input.max_package_bytes,
        "max_package_bytes",
        context.signal,
      );
      const sha1 = sha1Of(bytes);
      const base = file.path.slice(file.path.lastIndexOf("/") + 1);
      observed.set(base.toLowerCase(), {
        status: "found",
        path: file.name,
        sha1,
        bytes: bytes.length,
      });
      packages.push(
        await readPackage(
          bufferByteSource(bytes),
          file.name,
          "setup-bundle",
          sha1,
          context,
          limitations,
        ),
      );
    }
    let releases: SquirrelPackage["releases"] = null;
    if (releasesMember !== undefined && !releasesMember.entry.encrypted) {
      const text = decodeReleases(
        await readMember(
          releasesMember.entry,
          context.input.max_releases_bytes,
          "max_releases_bytes",
          context.signal,
        ),
        `Bundle member ${JSON.stringify(releasesMember.name)}`,
      );
      const parsed = parseSquirrelReleases(text);
      releases = {
        source: releasesMember.name,
        entries: parsed.entries.map((entry) =>
          checkRelease(
            entry,
            observed.get(entry.filename.toLowerCase()) ?? {
              status: "missing",
              path: entry.filename,
            },
          ),
        ),
        malformed_lines: [...parsed.malformedLines],
      };
      if (parsed.malformedLines.length > 0)
        limitations.push(
          `${String(parsed.malformedLines.length)} RELEASES line(s) are not \`SHA1 filename size\` entries; Squirrel refuses such a file.`,
        );
    } else if (releasesMember !== undefined)
      limitations.push(
        SQUIRREL_LIMITATIONS.encryptedMember(releasesMember.name),
      );
    if (packages.length === 0)
      limitations.push(
        "The bundle holds no -full.nupkg or -delta.nupkg member; the app it installs is unknown.",
      );
    return {
      artifact: context.artifact,
      kind: "setup",
      flavor: flavorOf(packages, "squirrel"),
      setup: { image_format: imageFormat, payload: payloadFacts, members },
      releases,
      packages,
      coverage: {
        status: coverageOf(
          listing.coverage.status,
          ...packages.map((entry) => entry.coverage),
          ...(packages.length === 0 ? (["unknown"] as const) : []),
        ),
        entries: members.length,
      },
      limitations: finishLimitations(limitations, packages),
    };
  } finally {
    await reader.close().catch(() => undefined);
  }
};

/**
 * Inspect one Squirrel.Windows artifact without running or applying it. The
 * selected file's bytes choose the reading: an MZ image is a Setup.exe, a ZIP
 * is a package, and other text is a RELEASES file.
 */
export const parseSquirrelPackage = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  assertArtifactReadActive(context.signal);
  if (source.prefix[0] === 0x4d && source.prefix[1] === 0x5a)
    return parseSetup(source, context);
  if (hasZipSignature(source.prefix)) return parsePackageFile(source, context);
  return parseReleasesFile(source, context);
};
