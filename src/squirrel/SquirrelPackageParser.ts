import { createHash } from "node:crypto";

import { ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";

import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  bufferByteSource,
  type ByteSource,
  type PrefixedByteSource,
} from "../domain/byteSource.js";
import { Budget } from "../domain/budget.js";
import { joinCoverageStatus, type CoverageStatus } from "../domain/coverage.js";
import {
  NUGET_NUPKG_BUDGETS,
  NUGET_NUPKG_FORMAT,
} from "../domain/nuget/nupkg.js";
import { zipLogicalPath } from "../domain/zipLogicalPath.js";
import {
  decodeLimit,
  ParseFailureError,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import {
  SQUIRREL_PACKAGE_BUDGETS,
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
import { parseNugetNupkg } from "../nuget/NugetNupkgParser.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
  RandomAccessZipReader,
  Zip64TailReader,
  checkZipPackageShortfall,
  isZipFileEntry,
  readBoundedZipMember,
  throwZipPackageFailure,
  zipDirectoryRecords,
  zipEntryNameLimitations,
  zipEntryPath,
  zipReaderListingCoverage,
  zipListingRecord,
  zipMemberSize,
  ZIP_READER_OPTIONS,
} from "../resources/index.js";

export const SQUIRREL_LIMITATIONS = {
  base: "This workflow reads Squirrel.Windows installers, packages and RELEASES files without running Setup.exe or Update.exe, applying delta packages, or contacting an update feed.",
  releasesNotChecked:
    "RELEASES entries that name a URL or a path outside the RELEASES directory are listed and not checked.",
  encryptedMember: (name: string) =>
    `Bundle member ${JSON.stringify(name)} is encrypted and was not read.`,
  undecodableReleasesMember: (name: string) =>
    `Bundle member ${JSON.stringify(name)} is not UTF-8 text; its release entries are unknown.`,
  deltaNotApplied:
    "Delta parts are listed with the app file each one patches; they are not applied and the files they produce are unknown.",
} as const;

const SHA1_CHUNK_BYTES = 1024 * 1024;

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
  readonly observeSibling: (
    filename: string,
  ) => Promise<SquirrelSiblingObservation>;
}

class EntryBudget {
  readonly #budget: Budget;
  constructor(readonly maximum: number) {
    this.#budget = new Budget(maximum);
  }

  get remaining(): number {
    return this.#budget.remaining;
  }

  get used(): number {
    return this.#budget.used;
  }

  exceeded(required: number): ParseFailureError<"limit"> {
    return decodeLimit(
      SQUIRREL_PACKAGE_FORMAT,
      `The Squirrel artifact needs at least ${String(required)} ZIP entries across its bundle and packages, above the ${String(this.maximum)}-entry budget.`,
      { name: "max_entries", maximum: this.maximum, required },
    );
  }

  exceededRecords(required: number): ParseFailureError<"limit"> {
    return decodeLimit(
      SQUIRREL_PACKAGE_FORMAT,
      `The Squirrel artifact declares ${String(required)} ZIP directory records, above the fixed ${String(SQUIRREL_PACKAGE_BUDGETS.max_entries.maximum)}-record allowance for stored records; raising max_entries does not raise this ceiling.`,
      {
        name: "max_entries",
        maximum: SQUIRREL_PACKAGE_BUDGETS.max_entries.maximum,
        required,
      },
    );
  }

  charge(count: number): void {
    this.#budget.charge(count, () => this.exceeded(this.used + count));
  }

  refund(count: number): void {
    this.#budget.refund(count);
  }
}

export const SQUIRREL_BUNDLE_EXPANDED_BYTES = "bundle_expanded_bytes";

class ExpansionBudget {
  readonly #budget: Budget;
  constructor(bundleBytes: number) {
    this.#budget = new Budget(artifactExpansionBudgetBytes(bundleBytes));
  }

  get maximum(): number {
    return this.#budget.maximum;
  }

  get used(): number {
    return this.#budget.used;
  }

  get remaining(): number {
    return this.#budget.remaining;
  }

  exceeded(required: number): ParseFailureError<"limit"> {
    return decodeLimit(
      SQUIRREL_PACKAGE_FORMAT,
      `The bundle members and package metadata read need at least ${String(required)} expanded bytes, above the ${String(this.maximum)}-byte allowance shared by every member of this bundle (500 times the bundle's size, at least 256 MiB); no parameter of this tool raises it.`,
      { name: SQUIRREL_BUNDLE_EXPANDED_BYTES, maximum: this.maximum, required },
    );
  }

  refusal(bytes: number): ParseFailureError<"limit"> {
    return this.exceeded(this.used + bytes);
  }

  charge(bytes: number): void {
    this.#budget.charge(bytes, () => this.refusal(bytes));
  }
}

const ownedZipSignal = (
  signal: AbortSignal | undefined,
): { readonly signal?: AbortSignal; readonly release: () => void } => {
  if (signal === undefined) return { release: () => undefined };
  const controller = new AbortController();
  const onAbort = () =>
    controller.abort(
      new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: signal.reason,
      }),
    );
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    release: () => signal.removeEventListener("abort", onAbort),
  };
};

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

class LimitationList {
  readonly #seen = new Set<string>();
  readonly values: string[] = [];

  constructor(...initial: readonly string[]) {
    this.push(...initial);
  }

  push(...limitations: readonly string[]): void {
    for (const limitation of limitations) {
      this.values.push(limitation);
      this.#seen.add(limitation);
    }
  }

  merge(limitations: readonly string[]): void {
    for (const limitation of limitations)
      if (!this.#seen.has(limitation)) this.push(limitation);
  }
}

const readPackage = async (
  source: PrefixedByteSource,
  name: string,
  origin: SquirrelPackageEntry["source"],
  sha1: string,
  context: SquirrelPackageContext,
  budget: EntryBudget,
  limitations: LimitationList,
  expansion?: ExpansionBudget,
): Promise<SquirrelPackageEntry> => {
  const allowance = budget.remaining;
  if (allowance < 1) throw budget.exceeded(budget.used + 1);
  let nuget;
  try {
    nuget = await parseNugetNupkg(
      source,
      {
        path: context.artifact.path,
        sha256: "0".repeat(64),
        bytes: source.size,
      },
      {
        path: context.artifact.path,
        max_file_bytes: source.size,
        max_entries: allowance,
        max_nuspec_bytes: NUGET_NUPKG_BUDGETS.max_nuspec_bytes.default_value,
      },
      context.signal,
      expansion,
    );
  } catch (cause: unknown) {
    if (
      cause instanceof ParseFailureError &&
      cause.failure.kind === "limit" &&
      cause.failure.format === NUGET_NUPKG_FORMAT &&
      cause.failure.limit.name === "max_entries"
    ) {
      const required = cause.failure.limit.required;
      throw budget.exceeded(
        budget.used + (typeof required === "number" ? required : allowance + 1),
      );
    }
    throw cause;
  }
  budget.charge(nuget.contents.length);
  const kind = squirrelPackageKind(name);
  limitations.merge(nuget.limitations);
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

const decodeReleases = (
  bytes: Uint8Array,
):
  | { readonly text: string }
  | { readonly text: undefined; readonly cause: unknown } => {
  try {
    return { text: decodeStrictUtf8(bytes, "strip-signature") };
  } catch (cause: unknown) {
    return { text: undefined, cause };
  }
};

const releasesTooLarge = (maximum: number, required: number) =>
  decodeLimit(
    SQUIRREL_PACKAGE_FORMAT,
    `RELEASES text needs ${String(required)} bytes, above the ${String(maximum)}-byte budget.`,
    { name: "max_releases_bytes", maximum, required },
  );

const isLocalReleaseName = (filename: string): boolean =>
  !/[/\\:]/u.test(filename) && filename !== "." && filename !== "..";

const nonLocalRelease = (filename: string): SquirrelSiblingObservation => ({
  status: "not-checked",
  path: filename,
  reason: "The entry names a URL or a path outside the RELEASES directory.",
});

const malformedReleasesLimitation = (count: number): string =>
  `${String(count)} RELEASES line(s) are not \`SHA1 filename size\` entries; Squirrel refuses such a file.`;

const checkReleases = async (
  entries: readonly ParsedReleaseEntry[],
  observe: (filename: string) => Promise<SquirrelSiblingObservation>,
  signal: AbortSignal | undefined,
  limitations: LimitationList,
): Promise<SquirrelReleaseEntry[]> => {
  const observed = new Map<string, SquirrelSiblingObservation>();
  const checked: SquirrelReleaseEntry[] = [];
  let skipped = false;
  for (const entry of entries) {
    assertArtifactReadActive(signal);
    let observation = observed.get(entry.filename);
    if (observation === undefined) {
      if (isLocalReleaseName(entry.filename))
        observation = await observe(entry.filename);
      else {
        skipped = true;
        observation = nonLocalRelease(entry.filename);
      }
      observed.set(entry.filename, observation);
    }
    checked.push(checkRelease(entry, observation));
  }
  if (skipped) limitations.push(SQUIRREL_LIMITATIONS.releasesNotChecked);
  return checked;
};

const releasesCoverage = (
  releases: NonNullable<SquirrelPackage["releases"]>,
): CoverageStatus =>
  releases.malformed_lines.length > 0 ||
  releases.entries.some((entry) => entry.check.status === "not-checked")
    ? "partial"
    : "complete";

const flavorOf = (
  packages: readonly SquirrelPackageEntry[],
  fallback: SquirrelFlavor = "unknown",
): SquirrelFlavor =>
  packages.find((entry) => entry.flavor !== "unknown")?.flavor ?? fallback;

export const squirrelSetupCoverage = (
  listing: CoverageStatus,
  packages: readonly Pick<SquirrelPackageEntry, "coverage">[],
  releases: SquirrelPackage["releases"],
  unreadMembers: boolean,
): CoverageStatus =>
  joinCoverageStatus([
    listing,
    ...packages.map((entry) => entry.coverage),
    ...(releases === null ? [] : [releasesCoverage(releases)]),
    ...(packages.length === 0 ? (["unknown"] as const) : []),
    ...(unreadMembers ? (["partial"] as const) : []),
  ]);

const finishLimitations = (
  limitations: LimitationList,
  packages: readonly SquirrelPackageEntry[],
): string[] => {
  if (packages.some((entry) => entry.delta_parts.length > 0))
    limitations.push(SQUIRREL_LIMITATIONS.deltaNotApplied);
  return limitations.values;
};

const parseReleasesFile = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const maximum = context.input.max_releases_bytes;
  if (source.size > maximum) throw releasesTooLarge(maximum, source.size);
  const decoded = decodeReleases(await source.readRange(0, source.size));
  if (decoded.text === undefined)
    throw unrecognizedInput(
      SQUIRREL_PACKAGE_FORMAT,
      "Selected file is not UTF-8 text.",
      { cause: decoded.cause },
    );
  const parsed = parseSquirrelReleases(decoded.text);
  if (parsed.entries.length === 0)
    throw unrecognizedInput(
      SQUIRREL_PACKAGE_FORMAT,
      "Selected file is not a Squirrel Setup.exe, .nupkg or RELEASES file: it holds no `SHA1 filename size` entry.",
    );
  const limitations = new LimitationList(SQUIRREL_LIMITATIONS.base);
  const entries = await checkReleases(
    parsed.entries,
    context.observeSibling,
    context.signal,
    limitations,
  );
  if (parsed.malformedLines.length > 0)
    limitations.push(malformedReleasesLimitation(parsed.malformedLines.length));
  const releases = {
    source: context.artifact.path,
    entries,
    malformed_lines: [...parsed.malformedLines],
  };
  const name = context.artifact.path.replaceAll("\\", "/");
  const base = name.slice(name.lastIndexOf("/") + 1);
  return {
    artifact: context.artifact,
    kind: "releases",
    flavor: /^releases-.+/iu.test(base) ? "velopack" : "unknown",
    setup: null,
    releases,
    packages: [],
    coverage: { status: releasesCoverage(releases), entries: entries.length },
    limitations: limitations.values,
  };
};

const parsePackageFile = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const limitations = new LimitationList(SQUIRREL_LIMITATIONS.base);
  const entry = await readPackage(
    source,
    context.artifact.path,
    "selected-file",
    await sourceSha1(source, context.signal),
    context,
    new EntryBudget(context.input.max_entries),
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

const listZip = async (
  reader: ZipReader<unknown>,
  zipSource: RandomAccessZipReader,
  source: ByteSource,
  budget: EntryBudget,
  signal: AbortSignal | undefined,
): Promise<{
  entries: Entry[];
  coverage: Awaited<ReturnType<typeof zipReaderListingCoverage>>;
}> => {
  const entries: Entry[] = [];
  let retained = 0;
  try {
    for await (const { entry, declaredEntries } of zipDirectoryRecords(
      reader,
    )) {
      assertArtifactReadActive(signal);
      if (entries.length >= SQUIRREL_PACKAGE_BUDGETS.max_entries.maximum)
        throw budget.exceededRecords(declaredEntries);
      if (isZipFileEntry(entry) && zipLogicalPath(zipEntryPath(entry)) !== "") {
        retained++;
        if (retained > budget.remaining)
          throw budget.exceeded(budget.used + declaredEntries);
      }
      entries.push(entry);
    }
  } catch (cause: unknown) {
    await checkZipPackageShortfall(
      cause,
      zipSource,
      SQUIRREL_PACKAGE_FORMAT,
      SQUIRREL_PACKAGE_BUDGETS.max_entries.maximum,
      signal,
    );
    return wrapZipFailure(cause);
  }
  budget.charge(retained);
  const coverage = await zipReaderListingCoverage(
    reader,
    entries.map(zipListingRecord),
    source.size,
    (at, length) => source.readRange(at, length),
  );
  return { entries, coverage };
};

const readMember = async (
  entry: FileEntry,
  maximum: number,
  name: "max_package_bytes" | "max_releases_bytes",
  shared: ExpansionBudget,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  const ownExceeded = (required?: number) =>
    decodeLimit(
      SQUIRREL_PACKAGE_FORMAT,
      `Bundle member ${JSON.stringify(entry.filename)} expands past the ${String(maximum)}-byte budget.`,
      { name, maximum, ...(required === undefined ? {} : { required }) },
    );
  const remaining = shared.remaining;
  const declared = zipMemberSize(entry.uncompressedSize);
  if (declared !== null && declared > maximum) throw ownExceeded(declared);
  const cap = Math.min(maximum, remaining);
  const exceeded =
    cap < maximum
      ? (required?: number) => shared.refusal(required ?? remaining + 1)
      : ownExceeded;
  const owned = ownedZipSignal(signal);
  try {
    const bytes = await readBoundedZipMember(
      entry,
      owned.signal,
      cap,
      exceeded,
    );
    shared.charge(bytes.length);
    return bytes;
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError) throw cause;
    if (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
      throw cause;
    return wrapZipFailure(cause, entry.compressionMethod);
  } finally {
    owned.release();
  }
};

const parseSetup = async (
  source: PrefixedByteSource,
  context: SquirrelPackageContext,
): Promise<SquirrelPackage> => {
  const limitations = new LimitationList(SQUIRREL_LIMITATIONS.base);
  const {
    imageFormat,
    payload,
    coverage: located,
    limitations: locationLimitations,
  } = await locateSquirrelSetupPayload(source);
  limitations.push(...locationLimitations);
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
      limitations: limitations.values,
    };
  }
  const bundle = await withPrefix(
    windowSource(source, payload.offset, payload.bytes),
  );
  const payloadSha256 = await sha256Of(bundle, context.signal);
  const zipSource = new RandomAccessZipReader(bundle, context.artifact.path);
  const reader = new ZipReader(
    new Zip64TailReader(zipSource),
    ZIP_READER_OPTIONS,
  );
  try {
    const budget = new EntryBudget(context.input.max_entries);
    const expansion = new ExpansionBudget(payload.bytes);
    const listing = await listZip(
      reader,
      zipSource,
      bundle,
      budget,
      context.signal,
    );
    limitations.push(...listing.coverage.limitations);
    const files = listing.entries.flatMap((entry) =>
      isZipFileEntry(entry) && zipLogicalPath(zipEntryPath(entry)) !== ""
        ? [
            {
              entry,
              name: zipEntryPath(entry),
              path: zipLogicalPath(zipEntryPath(entry)),
            },
          ]
        : [],
    );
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
      budget.refund(files.length);
      const entry = await readPackage(
        bundle,
        `${context.artifact.path}#${payload.location}`,
        "setup-bundle",
        await sourceSha1(bundle, context.signal),
        context,
        budget,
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
          status: joinCoverageStatus([
            located,
            listing.coverage.status,
            entry.coverage,
          ]),
          entries: entry.entries,
        },
        limitations: finishLimitations(limitations, [entry]),
      };
    }
    const members: NonNullable<SquirrelPackage["setup"]>["members"][number][] =
      [];
    const packageFiles: (typeof files)[number][] = [];
    const releasesMembers: (typeof files)[number][] = [];
    for (const file of files) {
      const { entry, name, path } = file;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(`ZIP member ${JSON.stringify(name)}: ${limitation}`);
      const role = squirrelBundleMemberRole(path);
      members.push({
        name,
        path,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        role,
        encrypted: entry.encrypted === true,
      });
      if (role === "releases") releasesMembers.push(file);
      else if (role === "full-package" || role === "delta-package")
        packageFiles.push(file);
    }
    const packages: SquirrelPackageEntry[] = [];
    const hashed = new Map<FileEntry, { sha1: string; bytes: number }>();
    const hashMember = async (file: (typeof files)[number]) => {
      const known = hashed.get(file.entry);
      if (known !== undefined) return { known, bytes: undefined };
      const bytes = await readMember(
        file.entry,
        context.input.max_package_bytes,
        "max_package_bytes",
        expansion,
        context.signal,
      );
      const facts = { sha1: sha1Of(bytes), bytes: bytes.length };
      hashed.set(file.entry, facts);
      return { known: facts, bytes };
    };
    let unreadMembers = false;
    for (const file of packageFiles) {
      if (file.entry.encrypted) {
        limitations.push(SQUIRREL_LIMITATIONS.encryptedMember(file.name));
        unreadMembers = true;
        continue;
      }
      const { known, bytes } = await hashMember(file);
      if (bytes === undefined) continue;
      packages.push(
        await readPackage(
          bufferByteSource(bytes),
          file.name,
          "setup-bundle",
          known.sha1,
          context,
          budget,
          limitations,
          expansion,
        ),
      );
    }
    const releasesMember = releasesMembers[0];
    if (releasesMembers.length > 1) unreadMembers = true;
    if (releasesMembers.length > 1)
      limitations.push(
        `The bundle holds ${String(releasesMembers.length)} RELEASES members; only ${JSON.stringify(releasesMember?.name)} was read.`,
      );
    let releases: SquirrelPackage["releases"] = null;
    let releasesText: string | undefined;
    if (releasesMember !== undefined) {
      if (releasesMember.entry.encrypted)
        limitations.push(
          SQUIRREL_LIMITATIONS.encryptedMember(releasesMember.name),
        );
      else {
        releasesText = decodeReleases(
          await readMember(
            releasesMember.entry,
            context.input.max_releases_bytes,
            "max_releases_bytes",
            expansion,
            context.signal,
          ),
        ).text;
        if (releasesText === undefined)
          limitations.push(
            SQUIRREL_LIMITATIONS.undecodableReleasesMember(releasesMember.name),
          );
      }
      if (releasesText === undefined) unreadMembers = true;
    }
    if (releasesMember !== undefined && releasesText !== undefined) {
      const parsed = parseSquirrelReleases(releasesText);
      const directory = releasesMember.path.slice(
        0,
        releasesMember.path.lastIndexOf("/") + 1,
      );
      const byPath = new Map<string, (typeof files)[number][]>();
      for (const file of files) {
        const key = file.path.toLowerCase();
        const shared = byPath.get(key);
        if (shared === undefined) byPath.set(key, [file]);
        else shared.push(file);
      }
      const observeMember = async (
        filename: string,
      ): Promise<SquirrelSiblingObservation> => {
        const target = `${directory}${filename}`;
        const matches = byPath.get(target.toLowerCase()) ?? [];
        const [only] = matches;
        if (only === undefined) {
          return listing.coverage.status === "complete"
            ? { status: "missing", path: target }
            : {
                status: "not-checked",
                path: target,
                reason: "The bundle listing is incomplete.",
              };
        }
        if (matches.length > 1)
          return {
            status: "not-checked",
            path: target,
            reason: `${String(matches.length)} bundle members share this name.`,
          };
        if (only.entry.encrypted)
          return {
            status: "not-checked",
            path: only.name,
            reason: "The bundle member is encrypted.",
          };
        if (
          (zipMemberSize(only.entry.uncompressedSize) ?? Infinity) >
          context.input.max_package_bytes
        )
          return {
            status: "not-checked",
            path: only.name,
            reason:
              "The bundle member is larger than max_package_bytes, so its SHA-1 was not checked.",
          };
        if (
          !hashed.has(only.entry) &&
          (zipMemberSize(only.entry.uncompressedSize) ?? Infinity) >
            expansion.remaining
        )
          return {
            status: "not-checked",
            path: only.name,
            reason:
              "The bundle member is larger than what remains of the bundle's shared expanded-byte allowance, so its SHA-1 was not checked.",
          };
        const { known } = await hashMember(only);
        return { status: "found", path: only.name, ...known };
      };
      releases = {
        source: releasesMember.name,
        entries: await checkReleases(
          parsed.entries,
          observeMember,
          context.signal,
          limitations,
        ),
        malformed_lines: [...parsed.malformedLines],
      };
      if (parsed.malformedLines.length > 0)
        limitations.push(
          malformedReleasesLimitation(parsed.malformedLines.length),
        );
    }
    if (packages.length === 0)
      limitations.push(
        "The bundle holds no .nupkg member; the app it installs is unknown.",
      );
    return {
      artifact: context.artifact,
      kind: "setup",
      flavor: flavorOf(packages, "squirrel"),
      setup: { image_format: imageFormat, payload: payloadFacts, members },
      releases,
      packages,
      coverage: {
        status: squirrelSetupCoverage(
          joinCoverageStatus([located, listing.coverage.status]),
          packages,
          releases,
          unreadMembers,
        ),
        entries: members.length,
      },
      limitations: finishLimitations(limitations, packages),
    };
  } finally {
    await reader.close().catch(() => undefined);
  }
};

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
