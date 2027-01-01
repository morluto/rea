import { addAbortListener } from "node:events";
import { createHash } from "node:crypto";

import { ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";

import { Budget } from "../domain/budget.js";
import type { PrefixedByteSource } from "../domain/byteSource.js";
import { joinCoverageStatus } from "../domain/coverage.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import {
  expandPythonWheelFilenameTags,
  parsePythonWheelFilename,
  PYTHON_WHEEL_FORMAT,
  PYTHON_WHEEL_RECORD_ALGORITHMS,
  pythonWheelEntryRole,
  type InspectPythonWheelInput,
  type PythonWheel,
  type PythonWheelRecordAlgorithm,
  type PythonWheelRecordState,
} from "../domain/python/wheel.js";
import {
  parsePythonWheelEntryPoints,
  parsePythonWheelHeaders,
  PYTHON_WHEEL_RECORD_CHECKPOINT,
  pythonWheelRecordSteps,
  pythonWheelHeaderValue,
  pythonWheelHeaderValues,
  type PythonWheelEntryPointDuplicates,
  type PythonWheelRecordRow,
} from "../domain/python/wheelMetadataText.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { zipLogicalPath } from "../domain/zipLogicalPath.js";
import {
  hasZipSignature,
  zipPackageTruncation,
} from "../domain/zipPackageFormat.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
  isZipFileEntry,
  yieldArtifactRead,
  RandomAccessZipReader,
  readBoundedZipMember,
  readZipMemberData,
  throwZipPackageFailure,
  Zip64TailReader,
  ZIP_READER_OPTIONS,
  checkZipPackageShortfall,
  zipDirectoryRecords,
  zipEntryNameLimitations,
  zipEntryPath,
  zipReaderListingCoverage,
  zipListingRecord,
  zipMemberSize,
} from "../resources/index.js";

/** Limitation wording owned by the parser; tests assert delivery through these. */
export const WHEEL_LIMITATIONS = {
  memberRoles:
    "Member roles are derived from path names in the ZIP; what an installer places or an interpreter loads is not observed.",
  recordMeaning:
    "A verified member matches the digest this wheel's own RECORD declares; that does not establish who built the wheel or that it matches a file published by an index.",
  notAWheelName:
    "The selected file name is not a wheel file name ({distribution}-{version}(-{build})?-{python}-{abi}-{platform}.whl); name components were not read.",
  noDistInfo:
    "No .dist-info directory is present; wheel metadata was not decoded.",
  ambiguousDistInfo: (directories: readonly string[]): string =>
    `More than one .dist-info directory is present (${directories.map((name) => JSON.stringify(name)).join(", ")}); wheel metadata was not decoded.`,
  missingMember: (path: string): string =>
    `${JSON.stringify(path)} is not present.`,
  missingLicenses: (root: string, missing: readonly string[]): string =>
    `License-File entries missing from ${JSON.stringify(root)}: ${missing.map((path) => JSON.stringify(path)).join(", ")}.`,
  duplicateMember: (path: string): string =>
    `More than one ZIP member is named ${JSON.stringify(path)}; it was not decoded.`,
  encryptedMember: (path: string): string =>
    `${JSON.stringify(path)} is encrypted and was not extracted.`,
  notUtf8: (path: string): string =>
    `${JSON.stringify(path)} is not valid UTF-8 text; it was not decoded.`,
  repeatedFields: (path: string, names: readonly string[]): string =>
    `${JSON.stringify(path)} declares single-use field(s) ${names.join(", ")} more than once; each was left unread.`,
  missingRequiredFields: (path: string, names: readonly string[]): string =>
    `${JSON.stringify(path)} lacks a nonempty value for required field(s) ${names.join(", ")}.`,
  unparsedLines: (path: string, count: number): string =>
    `${String(count)} line(s) of ${JSON.stringify(path)} are not in the expected form and were omitted.`,
  duplicateEntryPoints: (
    path: string,
    { count, firstIndex }: PythonWheelEntryPointDuplicates,
  ): string =>
    `${String(count)} declaration(s) in ${JSON.stringify(path)} repeat an entry point name within the same group. The first repeat is at entry_points[${String(firstIndex)}]. REA keeps every parsed declaration without choosing a target.`,
  sharedScriptNames: (
    path: string,
    { count, firstIndex }: PythonWheelEntryPointDuplicates,
  ): string =>
    `${String(count)} command name(s) in ${JSON.stringify(path)} appear in both console_scripts and gui_scripts. The first overlap is at entry_points[${String(firstIndex)}]. Both launchers can target the same installed path.`,
  packagedScriptNames: (
    count: number,
    firstEntry: number,
    firstMember: number,
  ): string =>
    `${String(count)} distinct launcher name(s) also occur as files in .data/scripts/. The first match pairs entry_points[${String(firstEntry)}] with contents[${String(firstMember)}]. An installer may keep only one command per name.`,
  malformedRecordRows: (count: number): string =>
    `${String(count)} RECORD row(s) do not have a path, an empty or algorithm=digest hash, and a size; they were omitted.`,
  duplicateRecordRows: (count: number): string =>
    `${String(count)} RECORD row(s) repeat an earlier row's path; each member was compared with the first row for its path.`,
  rowsWithoutMemberOmitted: (omitted: number, kept: number): string =>
    `${String(omitted)} further RECORD row(s) name no member; rows_without_member lists the first ${String(kept)}, bounded by max_entries.`,
  duplicatePath: (path: string): string =>
    `More than one ZIP member has the logical path ${JSON.stringify(path)}; each was compared with the RECORD row for that path.`,
  noTags:
    "No nonempty Tag field was read from WHEEL. The file name's compatibility tags could not be checked.",
  distributionMismatch:
    "The distribution name in the wheel file name differs from the Name field in METADATA after normalization.",
  versionMismatch:
    "The version in the wheel file name differs from the Version field in METADATA.",
  distInfoNameMismatch:
    "The distribution in the .dist-info directory name differs from the Name field in METADATA after normalization.",
  distInfoVersionMismatch:
    "The version in the .dist-info directory name differs from the Version field in METADATA.",
  buildMismatch:
    "The build tag in the file name differs from the Build field in WHEEL.",
  tagMismatch:
    "The compatibility tags in the file name differ from the Tag fields in WHEEL.",
  noRecord:
    "RECORD was not decoded, so no member was compared with a recorded digest.",
  verificationSkipped:
    "max_verified_bytes is 0, so no member was hashed against RECORD.",
  verificationStopped: (members: number, budget: number): string =>
    `${String(members)} member(s) were not hashed because the ${String(budget)}-byte max_verified_bytes budget was exhausted; raise max_verified_bytes to verify them.`,
  unsizedMembers: (members: number): string =>
    `${String(members)} member(s) declare no usable uncompressed size and were not hashed.`,
  encryptedMembers: (members: number): string =>
    `${String(members)} encrypted member(s) were not extracted or hashed.`,
  signatures: (members: readonly string[]): string =>
    `RECORD signature member(s) ${members.map((name) => JSON.stringify(name)).join(", ")} are present and were not verified.`,
} as const;

const requiresLicenseFiles = (version: string | null): boolean => {
  const parts = /^(\d+)\.(\d+)$/u.exec(version ?? "");
  if (parts === null) return false;
  const major = Number(parts[1]);
  return major > 2 || (major === 2 && Number(parts[2]) >= 4);
};

const BASE_LIMITATIONS = [
  "This workflow reads the wheel ZIP and its .dist-info metadata without installing, importing, or executing the package, resolving dependencies, or contacting an index.",
  "Metadata fields, requirements and entry points are recorded as declared; they do not establish runtime behavior or package safety.",
  WHEEL_LIMITATIONS.memberRoles,
  WHEEL_LIMITATIONS.recordMeaning,
  "Directory ZIP markers are omitted from contents; only file members are listed.",
] as const;

const wrapZipFailure = (cause: unknown, compressionMethod?: number): never =>
  throwZipPackageFailure(
    cause,
    PYTHON_WHEEL_FORMAT,
    "Python wheel",
    compressionMethod,
  );

interface InventoriedMember {
  readonly entry: FileEntry;
  readonly name: string;
  readonly path: string;
  readonly index: number;
}

const packagedScriptOverlap = (
  distInfo: string,
  files: readonly InventoriedMember[],
  entries: PythonWheel["entry_points"],
): string | undefined => {
  const root = `${distInfo.slice(0, -".dist-info".length)}.data/scripts/`;
  const scripts = new Map<string, number>();
  for (const { path, index } of files) {
    if (!path.startsWith(root)) continue;
    const name = path.slice(root.length);
    if (!name.includes("/") && !scripts.has(name)) scripts.set(name, index);
  }
  if (scripts.size === 0) return undefined;

  let first: { entry: number; member: number } | undefined;
  let count = 0;
  for (const [entry, { group, name }] of entries.entries()) {
    if (group !== "console_scripts" && group !== "gui_scripts") continue;
    const member = scripts.get(name);
    if (member === undefined) continue;
    first ??= { entry, member };
    count += 1;
    scripts.delete(name);
  }
  return first === undefined
    ? undefined
    : WHEEL_LIMITATIONS.packagedScriptNames(count, first.entry, first.member);
};

const RECORD_STATE_COUNTS: Readonly<
  Record<PythonWheelRecordState, keyof PythonWheel["record_states"]>
> = {
  verified: "verified",
  "hash-mismatch": "hash_mismatch",
  "size-mismatch": "size_mismatch",
  "no-hash": "no_hash",
  "unsupported-algorithm": "unsupported_algorithm",
  "not-listed": "not_listed",
  "record-signature": "record_signature",
  "not-verified": "not_verified",
};

const normalizedDistribution = (name: string): string =>
  name.toLowerCase().replace(/[-_.]+/gu, "-");

const normalizeLeadingDigits = (value: string): string =>
  value.replace(/^0+(?=\d)/u, "");

const wheelVersionPattern = new RegExp(
  [
    String.raw`^v?(?:(?<epoch>\d+)!)?(?<release>\d(?:[\d.]*\d)?)`,
    String.raw`(?:[._-]?(?<pre>alpha|a|beta|b|preview|pre|c|rc)[._-]?(?<preNumber>\d*))?`,
    String.raw`(?:-(?<implicitPost>\d+)|[._-]?(?:post|rev|r)[._-]?(?<post>\d*))?`,
    String.raw`(?:[._-]?dev[._-]?(?<dev>\d*))?`,
    String.raw`(?:\+(?<local>[a-z0-9][a-z0-9._-]*))?$`,
  ].join(""),
  "u",
);

const preReleaseLabel = (label: string | undefined) => {
  if (label === undefined) return undefined;
  if (label.startsWith("a")) return "a";
  if (label.startsWith("b")) return "b";
  return "rc";
};

const releaseNumber = (digits: string | undefined) =>
  digits === undefined ? undefined : normalizeLeadingDigits(digits || "0");

const versionParts = (version: string) => {
  if (/[^a-zA-Z0-9.!+_-]/u.test(version)) return undefined;
  const parts = wheelVersionPattern.exec(version.toLowerCase())?.groups;
  if (!parts) return undefined;
  const {
    epoch,
    release = "",
    pre,
    preNumber,
    implicitPost,
    post,
    dev,
    local = "",
  } = parts;
  if (release.includes("..") || /[._-](?:[._-]|$)/u.test(local))
    return undefined;
  return {
    epoch: normalizeLeadingDigits(epoch ?? "0"),
    release,
    pre: preReleaseLabel(pre),
    preNumber: releaseNumber(preNumber),
    post: releaseNumber(implicitPost ?? post),
    dev: releaseNumber(dev),
    local,
  };
};

const normalizedSegment = (value: string): string =>
  /^\d+$/u.test(value) ? normalizeLeadingDigits(value) : value;

const differentSegments = (
  named: string,
  declared: string,
  part: "release" | "local",
): boolean => {
  if (named === declared) return false;
  const padding = part === "release" ? "0" : "";
  const left = named.matchAll(/[a-z0-9]+/gu);
  const right = declared.matchAll(/[a-z0-9]+/gu);
  for (;;) {
    const a = left.next().value?.[0];
    const b = right.next().value?.[0];
    if (a === undefined && b === undefined) return false;
    if (normalizedSegment(a ?? padding) !== normalizedSegment(b ?? padding))
      return true;
  }
};

const differentVersions = (named: string, declared: string): boolean => {
  if (named === declared) return false;
  const left = versionParts(named);
  const right = versionParts(declared);
  if (left === undefined || right === undefined) return false;
  return (
    left.epoch !== right.epoch ||
    left.pre !== right.pre ||
    left.preNumber !== right.preNumber ||
    left.post !== right.post ||
    left.dev !== right.dev ||
    differentSegments(left.release, right.release, "release") ||
    differentSegments(left.local, right.local, "local")
  );
};

const distInfoIdentity = (directory: string | null) => {
  if (directory === null) return null;
  const [distribution, version, extra] = directory
    .slice(0, -".dist-info".length)
    .split("-", 3);
  return distribution && version && extra === undefined
    ? { distribution, version }
    : null;
};

const identityLimitations = (
  filename: PythonWheel["filename"],
  distInfo: string | null,
  metadata: NonNullable<PythonWheel["metadata"]>,
) => {
  const issues: string[] = [];
  for (const [identity, nameMismatch, versionMismatch] of [
    [
      filename,
      WHEEL_LIMITATIONS.distributionMismatch,
      WHEEL_LIMITATIONS.versionMismatch,
    ],
    [
      distInfoIdentity(distInfo),
      WHEEL_LIMITATIONS.distInfoNameMismatch,
      WHEEL_LIMITATIONS.distInfoVersionMismatch,
    ],
  ] as const) {
    if (identity === null) continue;
    if (
      metadata.name !== null &&
      normalizedDistribution(identity.distribution) !==
        normalizedDistribution(metadata.name)
    )
      issues.push(nameMismatch);
    if (
      metadata.version !== null &&
      differentVersions(identity.version, metadata.version)
    )
      issues.push(versionMismatch);
  }
  return issues;
};

const compatibilityTagSet = (tags: readonly string[]): Set<string> => {
  const identities = new Set<string>();
  for (const tag of tags) identities.add(tag.toLowerCase());
  return identities;
};

const isRecordAlgorithm = (
  algorithm: string,
): algorithm is PythonWheelRecordAlgorithm =>
  (PYTHON_WHEEL_RECORD_ALGORITHMS as readonly string[]).includes(algorithm);

const hashMember = async (
  member: InventoriedMember,
  algorithm: PythonWheelRecordAlgorithm,
  declared: number,
  signal: AbortSignal | undefined,
  zipSignal: AbortSignal | undefined,
): Promise<{ digest: string; bytes: number }> => {
  const hash = createHash(algorithm);
  let bytes = 0;
  let refusal: { readonly cause: unknown } | undefined;
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => {
      try {
        assertArtifactReadActive(signal);
        bytes += chunk.length;
        if (bytes > declared)
          throw malformedInput(
            PYTHON_WHEEL_FORMAT,
            `ZIP member ${JSON.stringify(member.path)} expands beyond its declared ${String(declared)}-byte size.`,
          );
        hash.update(chunk);
      } catch (cause: unknown) {
        refusal ??= { cause };
        throw cause;
      }
    },
  });
  try {
    await readZipMemberData(member.entry, writable, {
      checkSignature: true,
      ...(zipSignal === undefined ? {} : { signal: zipSignal }),
    });
  } catch (cause: unknown) {
    if (refusal !== undefined) throw refusal.cause;
    return wrapZipFailure(cause, member.entry.compressionMethod);
  }
  return { digest: hash.digest("base64url"), bytes };
};

export const parsePythonWheel = async (
  source: PrefixedByteSource,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectPythonWheelInput,
  signal?: AbortSignal,
): Promise<PythonWheel> => {
  if (source.size !== artifact.bytes)
    throw malformedInput(
      PYTHON_WHEEL_FORMAT,
      "Selected artifact length disagrees with the retained bytes.",
    );
  const truncation = await zipPackageTruncation(source.prefix, source.size);
  if (truncation !== undefined)
    throw truncatedInput(
      PYTHON_WHEEL_FORMAT,
      `Python wheel ${truncation.reason}.`,
      {
        offset: 0,
        field: "header",
        extent: truncation.extent,
      },
    );
  if (!hasZipSignature(source.prefix))
    throw unrecognizedInput(
      PYTHON_WHEEL_FORMAT,
      "Selected file is not a ZIP archive (Python wheel).",
    );
  const zipSource = new RandomAccessZipReader(source, artifact.path);
  const reader = new ZipReader(
    new Zip64TailReader(zipSource),
    ZIP_READER_OPTIONS,
  );
  const limitations: string[] = [...BASE_LIMITATIONS];
  const zipAbort = signal === undefined ? undefined : new AbortController();
  const zipSignal = zipAbort?.signal;
  const onAbort = () =>
    zipAbort?.abort(
      new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: signal?.reason,
      }),
    );
  const subscription = signal && addAbortListener(signal, onAbort);
  try {
    assertArtifactReadActive(signal);
    const entries: Entry[] = [];
    try {
      for await (const { entry, declaredEntries } of zipDirectoryRecords(
        reader,
      )) {
        assertArtifactReadActive(signal);
        if (entries.length >= input.max_entries)
          throw decodeLimit(
            PYTHON_WHEEL_FORMAT,
            `Python wheel ZIP declares ${String(declaredEntries)} entries, above the ${String(input.max_entries)}-entry budget.`,
            {
              name: "max_entries",
              maximum: input.max_entries,
              required: declaredEntries,
            },
          );
        entries.push(entry);
      }
    } catch (cause: unknown) {
      await checkZipPackageShortfall(
        cause,
        zipSource,
        PYTHON_WHEEL_FORMAT,
        input.max_entries,
        signal,
      );
      return wrapZipFailure(cause);
    }
    assertArtifactReadActive(signal);
    const listing = await zipReaderListingCoverage(
      reader,
      entries.map(zipListingRecord),
      source.size,
      (at, length) => source.readRange(at, length),
    );
    limitations.push(...listing.limitations);

    const files: InventoriedMember[] = [];
    const contents: PythonWheel["contents"] = [];
    const membersByPath = new Map<string, InventoriedMember[]>();
    const recordNames = new Set<string>();
    for (const entry of entries) {
      if (!isZipFileEntry(entry)) continue;
      const sourceName = zipEntryPath(entry);
      const path = zipLogicalPath(sourceName);
      if (path === "") continue;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(
          `ZIP member ${JSON.stringify(sourceName)}: ${limitation}`,
        );
      const member = { entry, name: sourceName, path, index: contents.length };
      files.push(member);
      recordNames.add(sourceName).add(path);
      const sharing = membersByPath.get(path);
      if (sharing === undefined) membersByPath.set(path, [member]);
      else sharing.push(member);
      contents.push({
        name: sourceName,
        path,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        role: pythonWheelEntryRole(path),
        encrypted: entry.encrypted === true,
        record: "not-verified",
      });
    }

    const filename = parsePythonWheelFilename(artifact.path) ?? null;
    if (filename === null) limitations.push(WHEEL_LIMITATIONS.notAWheelName);

    const distInfoDirectories = [
      ...new Set(
        files.flatMap(({ path }) => {
          const slash = path.indexOf("/");
          const head = slash === -1 ? "" : path.slice(0, slash);
          return head.endsWith(".dist-info") ? [head] : [];
        }),
      ),
    ];
    const distInfo =
      distInfoDirectories.length === 1 ? distInfoDirectories[0]! : null;
    if (distInfoDirectories.length === 0)
      limitations.push(WHEEL_LIMITATIONS.noDistInfo);
    else if (distInfo === null)
      limitations.push(
        WHEEL_LIMITATIONS.ambiguousDistInfo(distInfoDirectories),
      );

    let examinedMetadataBytes = 0;
    const readText = async (
      name: string,
      required: boolean,
    ): Promise<
      { path: string; bytes: number; text: string | undefined } | undefined
    > => {
      if (distInfo === null) return undefined;
      const path = `${distInfo}/${name}`;
      const members = membersByPath.get(path);
      if (members === undefined) {
        if (required) limitations.push(WHEEL_LIMITATIONS.missingMember(path));
        return undefined;
      }
      const member = members.length === 1 ? members[0]! : undefined;
      if (member === undefined) {
        limitations.push(WHEEL_LIMITATIONS.duplicateMember(path));
        return undefined;
      }
      if (member.entry.encrypted) {
        limitations.push(WHEEL_LIMITATIONS.encryptedMember(path));
        return undefined;
      }
      const maximum = input.max_metadata_bytes;
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedZipMember(
          member.entry,
          zipSignal,
          maximum,
          (requiredBytes) =>
            decodeLimit(
              PYTHON_WHEEL_FORMAT,
              `${JSON.stringify(path)} exceeds the ${String(maximum)}-byte budget.`,
              {
                name: "max_metadata_bytes",
                maximum,
                ...(requiredBytes === undefined
                  ? {}
                  : { required: requiredBytes }),
              },
            ),
        );
      } catch (cause: unknown) {
        return wrapZipFailure(cause, member.entry.compressionMethod);
      }
      examinedMetadataBytes += bytes.length;
      try {
        return {
          path,
          bytes: bytes.length,
          text: decodeStrictUtf8(bytes, "strip-signature"),
        };
      } catch {
        limitations.push(WHEEL_LIMITATIONS.notUtf8(path));
        return { path, bytes: bytes.length, text: undefined };
      }
    };
    const noteUnparsed = (path: string, count: number): void => {
      if (count > 0)
        limitations.push(WHEEL_LIMITATIONS.unparsedLines(path, count));
    };
    const noteRepeated = (path: string, names: readonly string[]): void => {
      if (names.length > 0)
        limitations.push(WHEEL_LIMITATIONS.repeatedFields(path, names));
    };

    const noteMissingRequired = (
      path: string,
      names: readonly string[],
    ): void => {
      if (names.length > 0)
        limitations.push(WHEEL_LIMITATIONS.missingRequiredFields(path, names));
    };

    let metadata: PythonWheel["metadata"] = null;
    const metadataText = await readText("METADATA", true);
    if (metadataText?.text !== undefined) {
      const { fields, unparsedLines } = parsePythonWheelHeaders(
        metadataText.text,
      );
      noteUnparsed(metadataText.path, unparsedLines);
      const repeated: string[] = [];
      const missing: string[] = [];
      const single = (name: string) =>
        pythonWheelHeaderValue(fields, name, repeated);
      const required = (name: string) =>
        pythonWheelHeaderValue(fields, name, repeated, missing);
      metadata = {
        source: { path: metadataText.path, bytes: metadataText.bytes },
        metadata_version: required("metadata-version"),
        name: required("name"),
        version: required("version"),
        summary: single("summary"),
        requires_python: single("requires-python"),
        license: single("license"),
        license_expression: single("license-expression"),
        requires_dist: pythonWheelHeaderValues(fields, "requires-dist"),
        provides_extra: pythonWheelHeaderValues(fields, "provides-extra"),
      };
      noteRepeated(metadataText.path, repeated);
      noteMissingRequired(metadataText.path, missing);
      limitations.push(...identityLimitations(filename, distInfo, metadata));
      if (
        distInfo !== null &&
        requiresLicenseFiles(metadata.metadata_version)
      ) {
        const missing = new Set(
          pythonWheelHeaderValues(fields, "license-file"),
        );
        if (missing.size > 0) {
          const root = `${distInfo}/licenses/`;
          for (const path of membersByPath.keys())
            if (path.startsWith(root)) missing.delete(path.slice(root.length));
          if (missing.size > 0)
            limitations.push(
              WHEEL_LIMITATIONS.missingLicenses(root, [...missing]),
            );
        }
      }
    }

    let wheel: PythonWheel["wheel"] = null;
    const wheelText = await readText("WHEEL", true);
    if (wheelText?.text !== undefined) {
      const { fields, unparsedLines } = parsePythonWheelHeaders(wheelText.text);
      noteUnparsed(wheelText.path, unparsedLines);
      const repeated: string[] = [];
      const missing: string[] = [];
      const single = (name: string) =>
        pythonWheelHeaderValue(fields, name, repeated);
      const purelib = single("root-is-purelib")?.toLowerCase();
      wheel = {
        source: { path: wheelText.path, bytes: wheelText.bytes },
        wheel_version: pythonWheelHeaderValue(
          fields,
          "wheel-version",
          repeated,
          missing,
        ),
        generator: single("generator"),
        root_is_purelib:
          purelib === "true" ? true : purelib === "false" ? false : null,
        build: single("build"),
        tags: pythonWheelHeaderValues(fields, "tag"),
      };
      noteMissingRequired(wheelText.path, missing);
      noteRepeated(wheelText.path, repeated);
      if (
        filename !== null &&
        filename.build !== null &&
        wheel.build !== null &&
        normalizeLeadingDigits(filename.build) !==
          normalizeLeadingDigits(wheel.build)
      )
        limitations.push(WHEEL_LIMITATIONS.buildMismatch);
      if (wheel.tags.length === 0) limitations.push(WHEEL_LIMITATIONS.noTags);
      else if (filename !== null) {
        const named = compatibilityTagSet(
          expandPythonWheelFilenameTags(filename),
        );
        const declared = compatibilityTagSet(wheel.tags);
        if (
          named.size !== declared.size ||
          [...named].some((tag) => !declared.has(tag))
        )
          limitations.push(WHEEL_LIMITATIONS.tagMismatch);
      }
    }

    let entryPoints: PythonWheel["entry_points"] = [];
    const entryPointsText = await readText("entry_points.txt", false);
    if (distInfo !== null && entryPointsText?.text !== undefined) {
      const parsed = parsePythonWheelEntryPoints(entryPointsText.text);
      noteUnparsed(entryPointsText.path, parsed.unparsedLines);
      if (parsed.duplicates !== undefined)
        limitations.push(
          WHEEL_LIMITATIONS.duplicateEntryPoints(
            entryPointsText.path,
            parsed.duplicates,
          ),
        );
      if (parsed.sharedScripts !== undefined)
        limitations.push(
          WHEEL_LIMITATIONS.sharedScriptNames(
            entryPointsText.path,
            parsed.sharedScripts,
          ),
        );
      entryPoints = parsed.entries;
      const overlap = packagedScriptOverlap(distInfo, files, entryPoints);
      if (overlap !== undefined) limitations.push(overlap);
    }

    const signatureMembers =
      distInfo === null
        ? []
        : ["RECORD.jws", "RECORD.p7s"]
            .map((name) => `${distInfo}/${name}`)
            .filter((path) => membersByPath.has(path));
    if (signatureMembers.length > 0)
      limitations.push(WHEEL_LIMITATIONS.signatures(signatureMembers));

    let record: PythonWheel["record"] = null;
    let recordRows: ReadonlyMap<string, PythonWheelRecordRow> | undefined;
    const recordText = await readText("RECORD", true);
    if (recordText?.text !== undefined) {
      const firstRows = new Map<string, PythonWheelRecordRow>();
      const withoutMember = new Set<string>();
      let rows = 0;
      let malformedRows = 0;
      let repeatedRows = 0;
      let withoutMemberOmitted = 0;
      for (const row of pythonWheelRecordSteps(recordText.text)) {
        if (row === PYTHON_WHEEL_RECORD_CHECKPOINT) {
          if (signal !== undefined) await yieldArtifactRead(signal);
          continue;
        }
        if (row === undefined) {
          malformedRows += 1;
          continue;
        }
        rows += 1;
        if (firstRows.has(row.path)) repeatedRows += 1;
        else if (recordNames.has(row.path)) firstRows.set(row.path, row);
        else if (withoutMember.has(row.path)) repeatedRows += 1;
        else if (withoutMember.size < input.max_entries)
          withoutMember.add(row.path);
        else withoutMemberOmitted += 1;
      }
      if (malformedRows > 0)
        limitations.push(WHEEL_LIMITATIONS.malformedRecordRows(malformedRows));
      if (repeatedRows > 0)
        limitations.push(WHEEL_LIMITATIONS.duplicateRecordRows(repeatedRows));
      if (withoutMemberOmitted > 0)
        limitations.push(
          WHEEL_LIMITATIONS.rowsWithoutMemberOmitted(
            withoutMemberOmitted,
            withoutMember.size,
          ),
        );
      recordRows = firstRows;
      record = {
        source: { path: recordText.path, bytes: recordText.bytes },
        rows,
        rows_without_member: [...withoutMember],
        rows_without_member_omitted: withoutMemberOmitted,
        signature_members: signatureMembers,
      };
    } else limitations.push(WHEEL_LIMITATIONS.noRecord);

    const budget = new Budget(input.max_verified_bytes);
    let stoppedByBudget = 0;
    let unsized = 0;
    let encrypted = 0;
    const recordState = async (
      member: InventoriedMember,
    ): Promise<PythonWheelRecordState> => {
      if (recordRows === undefined) return "not-verified";
      const row = recordRows.get(member.name) ?? recordRows.get(member.path);
      if (row === undefined)
        return signatureMembers.includes(member.path)
          ? "record-signature"
          : "not-listed";
      if (row.algorithm === null || row.digest === null) return "no-hash";
      if (!isRecordAlgorithm(row.algorithm)) return "unsupported-algorithm";
      if (member.entry.encrypted) {
        encrypted += 1;
        return "not-verified";
      }
      const declared = zipMemberSize(member.entry.uncompressedSize);
      if (declared === null) {
        unsized += 1;
        return "not-verified";
      }
      if (row.size !== null && row.size !== declared) return "size-mismatch";
      if (input.max_verified_bytes === 0) return "not-verified";
      if (!budget.tryCharge(declared)) {
        stoppedByBudget += 1;
        return "not-verified";
      }
      const hashed = await hashMember(
        member,
        row.algorithm,
        declared,
        signal,
        zipSignal,
      );
      if (row.size !== null && row.size !== hashed.bytes)
        return "size-mismatch";
      return hashed.digest === row.digest ? "verified" : "hash-mismatch";
    };
    const recordStates: PythonWheel["record_states"] = {
      verified: 0,
      hash_mismatch: 0,
      size_mismatch: 0,
      no_hash: 0,
      unsupported_algorithm: 0,
      not_listed: 0,
      record_signature: 0,
      not_verified: 0,
    };
    for (const member of files) {
      const state = await recordState(member);
      contents[member.index]!.record = state;
      recordStates[RECORD_STATE_COUNTS[state]] += 1;
    }
    for (const [path, members] of membersByPath)
      if (
        members.length > 1 &&
        members.some(
          ({ name }) => recordRows?.has(name) === true || recordRows?.has(path),
        )
      )
        limitations.push(WHEEL_LIMITATIONS.duplicatePath(path));
    const skipped = recordRows !== undefined && input.max_verified_bytes === 0;
    if (skipped) limitations.push(WHEEL_LIMITATIONS.verificationSkipped);
    if (stoppedByBudget > 0)
      limitations.push(
        WHEEL_LIMITATIONS.verificationStopped(
          stoppedByBudget,
          input.max_verified_bytes,
        ),
      );
    if (unsized > 0)
      limitations.push(WHEEL_LIMITATIONS.unsizedMembers(unsized));
    if (encrypted > 0)
      limitations.push(WHEEL_LIMITATIONS.encryptedMembers(encrypted));

    const unhashed =
      skipped || stoppedByBudget > 0 || unsized > 0 || encrypted > 0;

    const topLevel = [
      ...new Set(
        files.flatMap(({ path }) => {
          const slash = path.indexOf("/");
          if (slash === 0) return [];
          const head = slash === -1 ? path : path.slice(0, slash);
          return slash !== -1 &&
            (head.endsWith(".dist-info") || head.endsWith(".data"))
            ? []
            : [head];
        }),
      ),
    ];

    return {
      artifact: {
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      },
      filename,
      dist_info: distInfo,
      metadata,
      wheel,
      entry_points: entryPoints,
      record,
      record_states: recordStates,
      top_level: topLevel,
      contents,
      coverage: {
        status: unhashed
          ? joinCoverageStatus([listing.status, "partial"])
          : listing.status,
        entries: contents.length,
        examined_metadata_bytes: examinedMetadataBytes,
        verified_bytes: budget.used,
      },
      limitations,
    };
  } finally {
    subscription?.[Symbol.dispose]();
    await reader.close().catch(() => undefined);
  }
};
