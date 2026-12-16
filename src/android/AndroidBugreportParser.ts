import { ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";

import {
  ANDROID_BUGREPORT_FORMAT,
  androidBugreportEntryRole,
  isAndroidBugreportReportName,
  type AndroidBugreport,
  type InspectAndroidBugreportInput,
} from "../domain/android/bugreport.js";
import {
  AndroidBugreportScanner,
  type AndroidBugreportScan,
} from "../domain/android/bugreportScanner.js";
import { logicalPathNfc } from "../domain/artifactIdentity.js";
import type { PrefixedByteSource } from "../domain/byteSource.js";
import { joinCoverageStatus } from "../domain/coverage.js";
import {
  decodeLimit,
  malformedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { accountZipMemberRegion } from "../domain/zip/zipMemberRegion.js";
import { hasZipSignature } from "../domain/zipPackageFormat.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
  isZipFileEntry,
  RandomAccessZipReader,
  readBoundedZipMember,
  throwZipPackageFailure,
  Zip64TailReader,
  ZIP_READER_OPTIONS,
  zipDirectoryRecords,
  zipEntryNameLimitations,
  zipEntryPath,
  zipListingCoverage,
  zipLocalRecord,
  withoutCurrentDirectoryPrefix,
  zipMemberSize,
} from "../resources/index.js";

/** Limitation wording owned by the parser; tests assert delivery through these. */
export const BUGREPORT_LIMITATIONS = {
  memberRoles:
    "Member roles are derived from path names in the ZIP; members other than version.txt, main_entry.txt and the main report are listed and not read.",
  markerForm:
    "Sections and service dumps are recognized by the line forms dumpstate and dumpsys print around their output; a body line of the same form is indexed as one, and section bodies are not interpreted.",
  durations:
    "Durations are the values dumpstate and dumpsys printed for a title or service; a duration line is paired with the most recent earlier heading of that name still without one.",
  noMainReport:
    "No main report was selected: main_entry.txt is not usable and the archive root does not hold exactly one bugreport-*.txt member. The report was not scanned.",
  mainEntryMissing: (named: string): string =>
    `main_entry.txt names ${JSON.stringify(named)}, which is not a member of the archive.`,
  singleCandidate: (path: string): string =>
    `main_entry.txt is not usable; ${JSON.stringify(path)} was scanned as the only bugreport-*.txt member at the archive root.`,
  duplicateMember: (path: string): string =>
    `More than one ZIP member is named ${JSON.stringify(path)}; it was not read.`,
  encryptedMember: (path: string): string =>
    `${JSON.stringify(path)} is encrypted and was not extracted.`,
  oversizedTextMember: (path: string, maximum: number): string =>
    `${JSON.stringify(path)} is larger than the ${String(maximum)}-byte max_line_bytes budget for a one-line member; it was not read.`,
  notUtf8: (path: string): string =>
    `${JSON.stringify(path)} is not valid UTF-8 text; it was not decoded.`,
  noHeader:
    "The main report printed none of dumpstate's header fields before its first section.",
  noSections:
    "The main report contains no section heading; it may not be dumpstate output.",
  versionMismatch: (file: string, printed: string): string =>
    `version.txt (${JSON.stringify(file)}) differs from the report's printed bugreport format version (${JSON.stringify(printed)}).`,
  truncatedMarkers: (lines: number, budget: number): string =>
    `${String(lines)} line(s) that begin like a marker are longer than the ${String(budget)}-byte max_line_bytes budget and were not indexed; raise max_line_bytes to read them.`,
  truncatedHeaderFields: (fields: readonly string[], budget: number): string =>
    `Header field(s) ${fields.join(", ")} are printed on a line longer than the ${String(budget)}-byte max_line_bytes budget and were not read; raise max_line_bytes to read them.`,
  undecodableHeaderFields: (fields: readonly string[]): string =>
    `Header field(s) ${fields.join(", ")} are printed with bytes that are not valid UTF-8 and were not read; the bytes remain in the report.`,
  undecodableMarkers: (lines: number): string =>
    `${String(lines)} indexed marker line(s) are not valid UTF-8; undecodable bytes appear as U+FFFD in their titles.`,
  unmatchedServiceDurations: (lines: number): string =>
    `${String(lines)} dumpsys duration line(s) name no earlier service dump still awaiting one and were not attached.`,
} as const;

const BASE_LIMITATIONS = [
  "This workflow reads an acquired bugreport ZIP without a device, ADB, shell or network; it reports what the device wrote, not the device's current or complete state.",
  BUGREPORT_LIMITATIONS.memberRoles,
  BUGREPORT_LIMITATIONS.markerForm,
  BUGREPORT_LIMITATIONS.durations,
  "Directory ZIP markers are omitted from contents; only file members are listed.",
] as const;

const wrapZipFailure = (cause: unknown, compressionMethod?: number): never =>
  throwZipPackageFailure(
    cause,
    ANDROID_BUGREPORT_FORMAT,
    "Android bugreport",
    compressionMethod,
  );

interface InventoriedMember {
  readonly entry: FileEntry;
  /** ZIP member name as stored in the archive. */
  readonly name: string;
  readonly path: string;
}

/**
 * A member's logical path under the artifact inventory's rules, so a path
 * reported here is the `logical_path` inspect_artifact gives the same member:
 * leading `./` removed, NFC, trailing slashes dropped, backslashes literal.
 */
const inventoryLogicalPath = (name: string): string =>
  logicalPathNfc(withoutCurrentDirectoryPrefix(name)).replace(/\/+$/u, "");

/** Scan the main report's expanded bytes as a stream; nothing is retained. */
const scanReport = async (
  member: InventoriedMember,
  input: InspectAndroidBugreportInput,
  signal: AbortSignal | undefined,
  zipSignal: AbortSignal | undefined,
): Promise<AndroidBugreportScan> => {
  const maximum = input.max_report_bytes;
  const exceeded = (required?: number) =>
    decodeLimit(
      ANDROID_BUGREPORT_FORMAT,
      `The main report ${JSON.stringify(member.path)} exceeds the ${String(maximum)}-byte max_report_bytes budget.`,
      {
        name: "max_report_bytes",
        maximum,
        ...(required === undefined ? {} : { required }),
      },
    );
  const declared = zipMemberSize(member.entry.uncompressedSize);
  if (declared !== null && declared > maximum) throw exceeded(declared);
  const scanner = new AndroidBugreportScanner({
    maxLineBytes: input.max_line_bytes,
    maxRecords: input.max_records,
  });
  let bytes = 0;
  // zip.js reports a sink failure as its own stream-state error, so the
  // refusal raised while scanning is kept and rethrown as itself.
  let refusal: { readonly cause: unknown } | undefined;
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => {
      try {
        assertArtifactReadActive(signal);
        bytes += chunk.length;
        // A member without a usable declared size is stopped at the budget.
        if (bytes > maximum) throw exceeded();
        scanner.push(chunk);
      } catch (cause: unknown) {
        refusal ??= { cause };
        throw cause;
      }
    },
  });
  try {
    await member.entry.getData(writable, {
      checkSignature: true,
      ...(zipSignal === undefined ? {} : { signal: zipSignal }),
    });
  } catch (cause: unknown) {
    if (refusal !== undefined) throw refusal.cause;
    return wrapZipFailure(cause, member.entry.compressionMethod);
  }
  return scanner.finish();
};

/** Decode one bounded Android bugreport ZIP without a device or network. */
export const parseAndroidBugreport = async (
  source: PrefixedByteSource,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectAndroidBugreportInput,
  signal?: AbortSignal,
): Promise<AndroidBugreport> => {
  if (source.size !== artifact.bytes)
    throw malformedInput(
      ANDROID_BUGREPORT_FORMAT,
      "Selected artifact length disagrees with the retained bytes.",
    );
  // Bytes without a ZIP signature are another format, not a damaged archive.
  if (!hasZipSignature(source.prefix))
    throw unrecognizedInput(
      ANDROID_BUGREPORT_FORMAT,
      "Selected file is not a ZIP archive (Android bugreport).",
    );
  const reader = new ZipReader(
    new Zip64TailReader(new RandomAccessZipReader(source, artifact.path)),
    ZIP_READER_OPTIONS,
  );
  const limitations: string[] = [...BASE_LIMITATIONS];
  const zipAbort = signal === undefined ? undefined : new AbortController();
  const zipSignal = zipAbort?.signal;
  // zip.js throws its signal's reason. Give it an owned cancellation record
  // so an independent ZIP failure cannot be confused with the caller's reason.
  const onAbort = () =>
    zipAbort?.abort(
      new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: signal?.reason,
      }),
    );
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    assertArtifactReadActive(signal);
    // Count while enumerating so an oversized directory stops at the budget
    // instead of materializing and decoding every member first.
    const entries: Entry[] = [];
    try {
      for await (const { entry, declaredEntries } of zipDirectoryRecords(
        reader,
      )) {
        // zip.js observes cancellation for member reads, but not for directory enumeration.
        assertArtifactReadActive(signal);
        if (entries.length >= input.max_entries)
          throw decodeLimit(
            ANDROID_BUGREPORT_FORMAT,
            `Android bugreport ZIP declares ${String(declaredEntries)} entries, above the ${String(input.max_entries)}-entry budget.`,
            {
              name: "max_entries",
              maximum: input.max_entries,
              required: declaredEntries,
            },
          );
        entries.push(entry);
      }
    } catch (cause: unknown) {
      return wrapZipFailure(cause);
    }
    assertArtifactReadActive(signal);
    // The inventory comes from the central directory; local entries it omits
    // are only visible as bytes no listed record accounts for.
    const directoryOffset = reader.directoryOffset;
    const listing = zipListingCoverage(
      directoryOffset === undefined
        ? undefined
        : await accountZipMemberRegion(
            entries.map(zipLocalRecord),
            directoryOffset,
            (at, length) => source.readRange(at, length),
          ),
    );
    limitations.push(...listing.limitations);

    const files: InventoriedMember[] = [];
    const membersByPath = new Map<string, InventoriedMember[]>();
    for (const entry of entries) {
      if (!isZipFileEntry(entry)) continue;
      const name = zipEntryPath(entry);
      const path = inventoryLogicalPath(name);
      if (path === "") continue;
      for (const limitation of zipEntryNameLimitations(entry))
        limitations.push(`ZIP member ${JSON.stringify(name)}: ${limitation}`);
      const member = { entry, path, name };
      files.push(member);
      const sharing = membersByPath.get(path);
      if (sharing === undefined) membersByPath.set(path, [member]);
      else sharing.push(member);
    }

    /** The one usable member at a path; every reason it is unusable is recorded. */
    const usableMember = (path: string): InventoriedMember | undefined => {
      const members = membersByPath.get(path);
      if (members === undefined) return undefined;
      if (members.length > 1) {
        limitations.push(BUGREPORT_LIMITATIONS.duplicateMember(path));
        return undefined;
      }
      const member = members[0]!;
      if (member.entry.encrypted) {
        limitations.push(BUGREPORT_LIMITATIONS.encryptedMember(path));
        return undefined;
      }
      return member;
    };
    /** Read a one-line text member under the line budget. */
    const readLineMember = async (path: string): Promise<string | null> => {
      const member = usableMember(path);
      if (member === undefined) return null;
      const maximum = input.max_line_bytes;
      const oversized = new Error("one-line member over the line budget");
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedZipMember(
          member.entry,
          zipSignal,
          maximum,
          () => oversized,
        );
      } catch (cause: unknown) {
        if (cause !== oversized)
          return wrapZipFailure(cause, member.entry.compressionMethod);
        limitations.push(
          BUGREPORT_LIMITATIONS.oversizedTextMember(path, maximum),
        );
        return null;
      }
      try {
        return decodeStrictUtf8(bytes, "strip-signature").trim() || null;
      } catch {
        limitations.push(BUGREPORT_LIMITATIONS.notUtf8(path));
        return null;
      }
    };

    const formatVersion = await readLineMember("version.txt");
    const mainEntry = await readLineMember("main_entry.txt");
    let selected:
      | {
          member: InventoriedMember;
          by: NonNullable<AndroidBugreport["main_report"]>["selected_by"];
        }
      | undefined;
    if (mainEntry !== null) {
      const named = inventoryLogicalPath(mainEntry);
      if (!membersByPath.has(named))
        limitations.push(BUGREPORT_LIMITATIONS.mainEntryMissing(mainEntry));
      const member = usableMember(named);
      if (member !== undefined) selected = { member, by: "main-entry" };
    }
    if (selected === undefined) {
      const candidates = [...membersByPath.keys()].filter(
        isAndroidBugreportReportName,
      );
      const member =
        candidates.length === 1 ? usableMember(candidates[0]!) : undefined;
      if (member !== undefined) {
        selected = { member, by: "single-candidate" };
        limitations.push(BUGREPORT_LIMITATIONS.singleCandidate(member.path));
      }
    }

    let scan: AndroidBugreportScan | undefined;
    if (selected === undefined)
      limitations.push(BUGREPORT_LIMITATIONS.noMainReport);
    else {
      scan = await scanReport(selected.member, input, signal, zipSignal);
      if (scan.header === null)
        limitations.push(BUGREPORT_LIMITATIONS.noHeader);
      if (scan.sections.length === 0)
        limitations.push(BUGREPORT_LIMITATIONS.noSections);
      const printed = scan.header?.format_version ?? null;
      if (
        formatVersion !== null &&
        printed !== null &&
        formatVersion !== printed
      )
        limitations.push(
          BUGREPORT_LIMITATIONS.versionMismatch(formatVersion, printed),
        );
      if (scan.truncatedMarkerLines > 0)
        limitations.push(
          BUGREPORT_LIMITATIONS.truncatedMarkers(
            scan.truncatedMarkerLines,
            input.max_line_bytes,
          ),
        );
      if (scan.truncatedHeaderFields.length > 0)
        limitations.push(
          BUGREPORT_LIMITATIONS.truncatedHeaderFields(
            scan.truncatedHeaderFields,
            input.max_line_bytes,
          ),
        );
      if (scan.undecodableHeaderFields.length > 0)
        limitations.push(
          BUGREPORT_LIMITATIONS.undecodableHeaderFields(
            scan.undecodableHeaderFields,
          ),
        );
      if (scan.undecodableMarkerLines > 0)
        limitations.push(
          BUGREPORT_LIMITATIONS.undecodableMarkers(scan.undecodableMarkerLines),
        );
      if (scan.unmatchedServiceDurations > 0)
        limitations.push(
          BUGREPORT_LIMITATIONS.unmatchedServiceDurations(
            scan.unmatchedServiceDurations,
          ),
        );
    }
    const mainPath = selected?.member.path ?? null;
    // A report that was not scanned, or marker or header lines cut at the
    // line budget, leave a known gap in the index.
    const indexed =
      scan !== undefined &&
      scan.truncatedMarkerLines === 0 &&
      scan.truncatedHeaderFields.length === 0 &&
      scan.undecodableHeaderFields.length === 0;

    return {
      artifact: {
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      },
      format_version: formatVersion,
      main_report:
        selected === undefined || scan === undefined
          ? null
          : {
              name: selected.member.name,
              path: selected.member.path,
              bytes: scan.bytes,
              lines: scan.lines,
              selected_by: selected.by,
            },
      header: scan?.header ?? null,
      sections: scan?.sections ?? [],
      services: scan?.services ?? [],
      unmatched_durations: scan?.unmatchedDurations ?? [],
      contents: files.map(({ entry, name, path }) => ({
        name,
        path,
        uncompressed_size: zipMemberSize(entry.uncompressedSize),
        compressed_size: zipMemberSize(entry.compressedSize),
        role: androidBugreportEntryRole(path, mainPath),
        encrypted: entry.encrypted === true,
      })),
      coverage: {
        status: indexed
          ? listing.status
          : joinCoverageStatus([listing.status, "partial"]),
        entries: files.length,
        examined_report_bytes: scan?.bytes ?? 0,
      },
      limitations,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.close().catch(() => undefined);
  }
};
