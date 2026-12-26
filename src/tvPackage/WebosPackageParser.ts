import { posix } from "node:path";
import { scheduler } from "node:timers/promises";
import {
  decodeZstandardFramesCooperative,
  isZstandardTruncationReason,
} from "../domain/compression/zstandardExactFrame.js";
import { ZstandardFrameAllowanceError } from "../domain/compression/zstandardFrameAllowance.js";
import { decodeXz, hasXzMagic } from "../compression/xzDecoder.js";

import {
  AR_HEADER_BYTES as DEB_AR_HEADER_BYTES,
  AR_MAGIC as DEB_AR_MAGIC,
  ArNameTable,
  arInlineName,
  readArHeader,
} from "../domain/arFormat.js";
import { bufferView, matchesMagic } from "../domain/binaryContainer.js";
import { debArMemberRole } from "../domain/deb/debPackage.js";
import { deb822Paragraphs } from "../domain/desktop/aptRepositories.js";
import { gunzip, isGzip } from "../domain/desktop/gzipDocument.js";
import { parseTar, type TarEntry } from "../domain/tarArchive.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import type { ParseFailureError } from "../domain/parseFailure.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { countJsonValues } from "../domain/jsonValue.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { boundedList } from "../domain/boundedList.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
  unrecognizedInput,
} from "../domain/parseFailure.js";
import { isRecord } from "../kernel/isRecord.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  MAX_TV_PACKAGE_MANIFEST_JSON_VALUES,
  WEBOS_PACKAGE_FORMAT,
  isTvInterestingMemberKind,
  tvMemberMagicKind,
  tvPackageLogicalPath,
  tvPackagePathKind,
  tvPackagePathTraverses,
  type InspectWebosPackageInput,
  type TvMemberKind,
  type WebosPackage,
} from "../domain/tvPackage/tvPackage.js";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_AR_MEMBER_NAME_BYTES = 4096;
const MAX_TV_PACKAGE_TAR_BYTES = 256 * 1024 * 1024;

export const WEBOS_LIMITATIONS = {
  noExecution:
    "This workflow reads the .ipk ar container, control archive, and data archive without installing or launching on a webOS TV.",
  memberKinds:
    "Member kinds are derived from tar paths and, for hashed members, from leading magic bytes.",
  noControl: "No control file was found in the .ipk control archive.",
  noAppInfo: "No appinfo.json was found in the .ipk data archive.",
  malformedAppInfo: "appinfo.json is not valid JSON.",
  oversizedAppInfo: (path: string, limit: number): string =>
    `Manifest ${JSON.stringify(path)} exceeds the ${String(limit)}-byte manifest budget and was not parsed.`,
  overgrownAppInfo: (path: string, limit: number): string =>
    `Manifest ${JSON.stringify(path)} exceeds ${String(limit)} JSON values and was not parsed.`,
  unsupportedArchiveCompression: (name: string): string =>
    `Archive member ${JSON.stringify(name)} uses a compression format not decoded by the webOS .ipk reader.`,
  traversalMember: (path: string): string =>
    `Member ${JSON.stringify(path)} contains a path-traversal or rooted segment.`,
} as const;

interface TarEntryRecord {
  readonly path: string;
  readonly bytes: number;
  readonly type: TarEntry["type"];
  readonly kind: TvMemberKind;
  readonly linkTarget: string | null;
  readonly data: Buffer;
}

const decompressTarMember = async (
  name: string,
  raw: Buffer,
  budget: Budget,
  signal?: AbortSignal,
): Promise<Buffer | null> => {
  const lower = name.toLowerCase();
  if (lower.endsWith(".tar")) {
    budget.charge(raw.byteLength, () =>
      decodeLimit(
        WEBOS_PACKAGE_FORMAT,
        "Expanded tar exceeds archive budget.",
        {
          name: "max_expansion_bytes",
          maximum: budget.maximum,
        },
      ),
    );
    return raw;
  }

  const maximum = Math.min(budget.remaining, MAX_TV_PACKAGE_TAR_BYTES);
  // Synchronous zlib decoders require a positive cap. The budget charge
  // below still rejects output when the remaining budget is zero.
  const maxOutputLength = Math.max(1, maximum);
  const fixedCeiling = maximum === MAX_TV_PACKAGE_TAR_BYTES;
  const oversize = (cause?: unknown) =>
    decodeLimit(
      WEBOS_PACKAGE_FORMAT,
      `Expanded ${name} exceeds the ${String(maximum)}-byte ${fixedCeiling ? "decoded tar ceiling" : "remaining archive budget"}.`,
      fixedCeiling
        ? { name: "decoded_tar_bytes", maximum }
        : { name: "max_expansion_bytes", maximum: budget.maximum },
      { cause },
    );
  let out: Buffer;
  if (lower.endsWith(".tar.xz") || hasXzMagic(raw)) {
    const result = await decodeXz(
      raw,
      maximum,
      signal,
      "inspect_webos_package",
    );
    if (!result.ok) {
      if (result.error.kind === "too_large") throw oversize();
      if (result.error.kind === "dictionary_too_large")
        throw decodeLimit(
          WEBOS_PACKAGE_FORMAT,
          "XZ dictionary exceeds decoder allowance.",
          {
            name: "xz_dictionary_bytes",
            maximum: result.error.maximum,
            required: result.error.dictionaryBytes,
          },
        );
      if (result.error.kind === "unavailable")
        throw unsupportedInput(
          WEBOS_PACKAGE_FORMAT,
          "XZ decoder is unavailable on this platform.",
        );
      if (result.error.kind === "truncated")
        throw truncatedInput(WEBOS_PACKAGE_FORMAT, "Truncated tar.xz archive.");
      throw malformedInput(WEBOS_PACKAGE_FORMAT, "Unreadable tar.xz archive.");
    }
    out = bufferView(result.value);
  } else if (lower.endsWith(".tar.gz") || isGzip(raw)) {
    const result = gunzip(raw, maxOutputLength);
    if (!result.ok) {
      if (result.error === "too_large") throw oversize();
      throw malformedInput(WEBOS_PACKAGE_FORMAT, "Unreadable tar.gz archive.");
    }
    out = result.value;
  } else if (lower.endsWith(".tar.zst") || matchesMagic(raw, ZSTD_MAGIC)) {
    const result = await decodeZstandardFramesCooperative(
      raw,
      { maxOutputLength, mode: "exact" },
      async () => {
        await scheduler.yield();
        if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
      },
    );
    if (!result.ok) {
      if (result.reason === "invalid_allowance" && result.configuration)
        throw result.configuration;
      if (result.reason === "work_limit")
        throw new ZstandardFrameAllowanceError(
          { maxFrames: result.value ?? 0, source: result.source ?? "default" },
          result.offset,
        );
      if (result.reason === "output_limit") throw oversize(result);
      if (isZstandardTruncationReason(result.reason))
        throw truncatedInput(
          WEBOS_PACKAGE_FORMAT,
          "Truncated tar.zst archive.",
          {
            offset: result.offset,
            field: result.reason,
          },
        );
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "Unreadable tar.zst archive.",
        {
          offset: result.offset,
          field: result.reason,
        },
      );
    }
    out = result.bytes;
  } else {
    return null;
  }
  budget.charge(out.byteLength, oversize);
  return out;
};

const walkTarEntries = (
  tarBytes: Buffer,
  maxEntries: number,
  manifestName: string,
  expansionBudget: Budget,
  metadataBudget: Budget,
  signal?: AbortSignal,
) => {
  const entries: TarEntryRecord[] = [];
  let manifest: TarEntryRecord | undefined;
  let totalEntries = 0;
  let manifestCount = 0;
  const result = parseTar<
    | ParseFailureError<"malformed">
    | ParseFailureError<"limit">
    | ParseFailureError<"unsupported">
  >(
    tarBytes,
    Number.MAX_SAFE_INTEGER,
    manifestName,
    { resource: "max_expansion_bytes", budget: expansionBudget },
    {
      requireEndMarkers: true,
      retainEntries: false,
      onBlock: () => {
        if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
      },
      formatFailure: (kind, message) => {
        if (kind === "unsupported")
          return unsupportedInput(WEBOS_PACKAGE_FORMAT, message);
        return malformedInput(
          WEBOS_PACKAGE_FORMAT,
          kind === "truncated" && message.startsWith("tar member in ")
            ? `Truncated tar entry data: ${message}`
            : message,
        );
      },
      capacityFailure: (name, maximum, message) =>
        decodeLimit(WEBOS_PACKAGE_FORMAT, message, { name, maximum }),
      allowanceFailure: (name, maximum, message) =>
        decodeLimit(WEBOS_PACKAGE_FORMAT, message, { name, maximum }),
      onEntry: (item, data, _typeflag, size, undecodable) => {
        if (undecodable)
          throw malformedInput(
            WEBOS_PACKAGE_FORMAT,
            "Invalid UTF-8 tar entry name or link.",
          );
        if (item.type === "directory") return;
        totalEntries += 1;
        const path = tvPackageLogicalPath(item.path);
        const isManifest =
          path === manifestName || path.endsWith(`/${manifestName}`);
        if (isManifest) manifestCount += 1;
        if (totalEntries > maxEntries) return;

        const pathKind = tvPackagePathKind(path);
        const kind =
          data.byteLength > 0 && pathKind === "unknown"
            ? tvMemberMagicKind(data, pathKind)
            : pathKind;
        const text = [path, item.link_target];
        if (isTvInterestingMemberKind(kind)) text.push(path);
        metadataBudget.charge(
          jsonValueByteLength(text, metadataBudget.remaining + 1),
          () =>
            decodeLimit(
              WEBOS_PACKAGE_FORMAT,
              "Retained tar path and link metadata exceeds max_metadata_bytes.",
              { name: "max_metadata_bytes", maximum: metadataBudget.maximum },
            ),
        );
        const entry: TarEntryRecord = {
          path,
          bytes: size,
          type: item.type,
          kind,
          linkTarget: item.link_target,
          data: bufferView(data),
        };
        if (isManifest && manifest === undefined) manifest = entry;
        entries.push(entry);
      },
    },
  );
  if (result.error !== undefined) throw result.error;
  return {
    entries,
    manifest,
    duplicateManifests: manifestCount > 1,
    manifestBeyondLimit: manifestCount > 0 && manifest === undefined,
    totalEntries,
    truncated: totalEntries > maxEntries,
    trailingNonZeroBytes: result.trailingNonZeroBytes,
  };
};

const stringField = (
  record: Record<string, unknown>,
  key: string,
): string | null => {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
};

const stringArrayField = (
  record: Record<string, unknown>,
  key: string,
): string[] => {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
};

export interface ParsedWebosArchive {
  readonly package_kind: "ipk";
  readonly ar_members: WebosPackage["ar_members"];
  readonly control: WebosPackage["control"];
  readonly appinfo: WebosPackage["appinfo"];
  readonly contents: WebosPackage["contents"];
  readonly interesting_members: WebosPackage["interesting_members"];
  readonly coverage: WebosPackage["coverage"];
}

type ArMemberName = Exclude<
  Extract<ReturnType<typeof readArHeader>, { ok: true }>["value"]["name"],
  { kind: "gnu-table" | "symbol-table" }
>;
const arMemberNameTooLong = (length: number) =>
  decodeLimit(
    WEBOS_PACKAGE_FORMAT,
    `ar member name of ${String(length)} bytes exceeds the ${String(MAX_AR_MEMBER_NAME_BYTES)}-byte name limit.`,
    {
      name: "ar_member_name_bytes",
      maximum: MAX_AR_MEMBER_NAME_BYTES,
      required: length,
    },
  );

const resolveArMember = (
  name: ArMemberName,
  memberData: Buffer,
  nameTable: ArNameTable | null,
) => {
  let resolvedName: string;
  let payload = memberData;
  if (name.kind === "short") {
    resolvedName = name.value;
  } else if (name.kind === "gnu-reference") {
    if (nameTable === null) {
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "ar member references GNU long-name table before // appeared.",
      );
    }
    const lookup = nameTable.resolve(name.offset, MAX_AR_MEMBER_NAME_BYTES);
    if (!lookup.ok) {
      if (lookup.error.kind === "limit")
        throw arMemberNameTooLong(lookup.error.required);
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        `Invalid ar long-name reference at offset ${String(name.offset)}.`,
      );
    }
    const decoded = decodeUtf8PreservingBomOrNull(lookup.value);
    if (decoded === null || decoded.includes("\0"))
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "GNU ar name is not valid UTF-8 or contains a NUL.",
      );
    resolvedName = decoded;
  } else {
    if (name.length > MAX_AR_MEMBER_NAME_BYTES)
      throw arMemberNameTooLong(name.length);
    if (name.length > memberData.byteLength)
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "BSD ar long name extends past the end of the file.",
      );
    const inlineBytes = arInlineName(memberData.subarray(0, name.length));
    const decoded =
      inlineBytes === null ? null : decodeUtf8PreservingBomOrNull(inlineBytes);
    if (decoded === null)
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "BSD ar name is not valid UTF-8 or contains an interior NUL.",
      );
    resolvedName = decoded;
    payload = memberData.subarray(name.length);
  }

  return { resolvedName, payload };
};

const readArMembers = (
  buf: Buffer,
  input: InspectWebosPackageInput,
  signal?: AbortSignal,
) => {
  let offset = DEB_AR_MAGIC.byteLength;
  let nameTable: ArNameTable | null = null;
  let arTruncated = false;
  const arMembers: WebosPackage["ar_members"] = [];
  let controlArchive: { name: string; data: Buffer } | null = null;
  let dataArchive: { name: string; data: Buffer } | null = null;
  let controlCount = 0;
  let dataCount = 0;

  while (offset < buf.byteLength) {
    if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
    if (buf.byteLength - offset < DEB_AR_HEADER_BYTES)
      throw malformedInput(WEBOS_PACKAGE_FORMAT, "Truncated ar member header.");
    const headerResult = readArHeader(
      buf.subarray(offset, offset + DEB_AR_HEADER_BYTES),
    );
    if (!headerResult.ok) {
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        `Malformed ar member header at offset ${String(offset)} (${headerResult.error}).`,
      );
    }
    const header = headerResult.value;
    const dataStart = offset + DEB_AR_HEADER_BYTES;
    const dataEnd = dataStart + header.size;
    if (dataEnd > buf.byteLength) {
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        `Truncated ar member data at offset ${String(offset)}.`,
      );
    }
    const memberData = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + (header.size % 2);

    if (header.name.kind === "gnu-table") {
      nameTable = new ArNameTable(memberData);
      continue;
    }
    if (header.name.kind === "symbol-table") {
      continue;
    }

    const { resolvedName, payload } = resolveArMember(
      header.name,
      memberData,
      nameTable,
    );

    const role = debArMemberRole(resolvedName);
    if (arMembers.length < input.max_entries)
      arMembers.push({
        name: resolvedName,
        bytes: payload.byteLength,
        role,
      });
    else arTruncated = true;
    if (role === "control") {
      controlCount += 1;
      if (controlCount === 1)
        controlArchive = { name: resolvedName, data: payload };
    } else if (role === "data") {
      dataCount += 1;
      if (dataCount === 1) dataArchive = { name: resolvedName, data: payload };
    }
  }

  return {
    arMembers,
    arTruncated,
    controlArchive: controlCount === 1 ? controlArchive : null,
    dataArchive: dataCount === 1 ? dataArchive : null,
    duplicateControl: controlCount > 1,
    duplicateData: dataCount > 1,
  };
};

const readControlArchive = async (
  controlArchive: { name: string; data: Buffer } | null,
  input: InspectWebosPackageInput,
  expansionBudget: Budget,
  metadataBudget: Budget,
  limitations: Set<string>,
  signal?: AbortSignal,
) => {
  let controlTruncated = false;
  let examinedManifestBytes = 0;
  let unreadableEntries = 0;
  let controlResult: WebosPackage["control"] = null;

  if (controlArchive !== null) {
    const controlTar = await decompressTarMember(
      controlArchive.name,
      controlArchive.data,
      expansionBudget,
      signal,
    );
    if (controlTar === null) {
      unreadableEntries += 1;
      limitations.add(
        WEBOS_LIMITATIONS.unsupportedArchiveCompression(controlArchive.name),
      );
    } else {
      const walked = walkTarEntries(
        controlTar,
        input.max_entries,
        "control",
        expansionBudget,
        metadataBudget,
        signal,
      );
      controlTruncated = walked.truncated;
      if (walked.trailingNonZeroBytes > 0) {
        unreadableEntries += 1;
        limitations.add(
          String(walked.trailingNonZeroBytes) +
            " non-zero bytes follow the control tar end marker; they were not inventoried.",
        );
      }
      if (walked.truncated)
        limitations.add(
          "Control archive listing was truncated by max_entries.",
        );
      const controlEntry = walked.manifest;
      if (walked.duplicateManifests) {
        limitations.add(
          "Duplicate control manifest candidates were not parsed.",
        );
      } else if (controlEntry === undefined) {
        limitations.add(
          walked.manifestBeyondLimit
            ? "control appears beyond the max_entries limit and was not parsed."
            : WEBOS_LIMITATIONS.noControl,
        );
      } else if (controlEntry.type !== "file") {
        limitations.add("The control manifest is not a regular file.");
      } else if (controlEntry.data.byteLength > input.max_manifest_bytes) {
        unreadableEntries += 1;
        limitations.add(
          WEBOS_LIMITATIONS.oversizedAppInfo(
            controlEntry.path,
            input.max_manifest_bytes,
          ),
        );
      } else {
        examinedManifestBytes += controlEntry.data.byteLength;
        const controlText = decodeUtf8PreservingBomOrNull(controlEntry.data);
        if (controlText === null) {
          unreadableEntries += 1;
          limitations.add(
            `Control manifest ${JSON.stringify(controlEntry.path)} is not valid UTF-8.`,
          );
        } else {
          const fields = deb822Paragraphs(controlText, 1)[0];
          controlResult = {
            present: true,
            path: controlEntry.path,
            package: fields?.get("package") ?? null,
            version: fields?.get("version") ?? null,
            architecture: fields?.get("architecture") ?? null,
            maintainer: fields?.get("maintainer") ?? null,
            description: fields?.get("description") ?? null,
          };
        }
      }
    }
  } else {
    limitations.add(
      "No unique control archive is available; control metadata was not read.",
    );
  }

  return {
    controlTruncated,
    examinedManifestBytes,
    unreadableEntries,
    controlResult,
  };
};

const parseAppInfoJson = (
  appInfoEntry: TarEntryRecord,
  limitations: Set<string>,
): unknown => {
  const jsonText = decodeUtf8PreservingBomOrNull(appInfoEntry.data);
  let parsed: unknown = null;
  if (jsonText !== null) {
    const valueCount = countJsonValues(
      jsonText,
      MAX_TV_PACKAGE_MANIFEST_JSON_VALUES,
    );
    if (valueCount > MAX_TV_PACKAGE_MANIFEST_JSON_VALUES) {
      limitations.add(
        WEBOS_LIMITATIONS.overgrownAppInfo(
          appInfoEntry.path,
          MAX_TV_PACKAGE_MANIFEST_JSON_VALUES,
        ),
      );
    } else {
      try {
        parsed = JSON.parse(jsonText.replace(/^\uFEFF/u, ""));
      } catch {
        parsed = null;
      }
    }
  }
  return parsed;
};

const readAppInfo = (
  walked: ReturnType<typeof walkTarEntries>,
  memberPaths: Set<string>,
  input: InspectWebosPackageInput,
  limitations: Set<string>,
) => {
  let appinfoResult: WebosPackage["appinfo"] = null;
  let examinedManifestBytes = 0;
  let unreadableEntries = 0;
  const appInfoEntry = walked.manifest;
  if (walked.duplicateManifests) {
    limitations.add(
      "Duplicate appinfo.json manifest candidates were not parsed.",
    );
  } else if (appInfoEntry === undefined) {
    limitations.add(
      walked.manifestBeyondLimit
        ? "appinfo.json appears beyond the max_entries limit and was not parsed."
        : WEBOS_LIMITATIONS.noAppInfo,
    );
  } else if (appInfoEntry.type !== "file") {
    limitations.add("The appinfo.json manifest is not a regular file.");
  } else if (appInfoEntry.data.byteLength > input.max_manifest_bytes) {
    unreadableEntries += 1;
    limitations.add(
      WEBOS_LIMITATIONS.oversizedAppInfo(
        appInfoEntry.path,
        input.max_manifest_bytes,
      ),
    );
  } else {
    examinedManifestBytes += appInfoEntry.data.byteLength;
    const digest = sha256Hex(appInfoEntry.data);
    const parsed = parseAppInfoJson(appInfoEntry, limitations);
    if (!isRecord(parsed)) {
      limitations.add(WEBOS_LIMITATIONS.malformedAppInfo);
      appinfoResult = {
        present: true,
        path: appInfoEntry.path,
        bytes: appInfoEntry.data.byteLength,
        sha256: digest,
        well_formed: false,
        id: null,
        version: null,
        vendor: null,
        type: null,
        main: null,
        main_present: null,
        title: null,
        required_permissions: [],
        services: [],
      };
    } else {
      const mainValue = stringField(parsed, "main");
      const appDir = posix.dirname(appInfoEntry.path);
      const resolvedMain =
        mainValue === null
          ? null
          : appDir === "."
            ? posix.normalize(tvPackageLogicalPath(mainValue))
            : posix.normalize(
                posix.join(appDir, tvPackageLogicalPath(mainValue)),
              );
      appinfoResult = {
        present: true,
        path: appInfoEntry.path,
        bytes: appInfoEntry.data.byteLength,
        sha256: digest,
        well_formed: true,
        id: stringField(parsed, "id"),
        version: stringField(parsed, "version"),
        vendor: stringField(parsed, "vendor"),
        type: stringField(parsed, "type"),
        main: mainValue,
        main_present:
          resolvedMain === null
            ? null
            : memberPaths.has(resolvedMain)
              ? true
              : walked.truncated
                ? null
                : false,
        title: stringField(parsed, "title"),
        required_permissions: stringArrayField(parsed, "requiredPermissions"),
        services: stringArrayField(parsed, "services"),
      };
    }
  }
  return { appinfoResult, examinedManifestBytes, unreadableEntries };
};

const readDataArchive = async (
  dataArchive: { name: string; data: Buffer } | null,
  input: InspectWebosPackageInput,
  expansionBudget: Budget,
  metadataBudget: Budget,
  limitations: Set<string>,
  signal?: AbortSignal,
) => {
  let examinedManifestBytes = 0;
  let unreadableEntries = 0;
  const contents: WebosPackage["contents"] = [];
  const interestingItems: WebosPackage["interesting_members"][number][] = [];
  let totalEntries: number | null = null;
  let truncated = false;
  let appinfoResult: WebosPackage["appinfo"] = null;

  if (dataArchive !== null) {
    const dataTar = await decompressTarMember(
      dataArchive.name,
      dataArchive.data,
      expansionBudget,
      signal,
    );
    if (dataTar === null) {
      unreadableEntries += 1;
      limitations.add(
        WEBOS_LIMITATIONS.unsupportedArchiveCompression(dataArchive.name),
      );
    } else {
      const walked = walkTarEntries(
        dataTar,
        input.max_entries,
        "appinfo.json",
        expansionBudget,
        metadataBudget,
        signal,
      );
      totalEntries = walked.totalEntries;
      if (walked.trailingNonZeroBytes > 0) {
        unreadableEntries += 1;
        limitations.add(
          String(walked.trailingNonZeroBytes) +
            " non-zero bytes follow the data tar end marker; they were not inventoried.",
        );
      }
      truncated = walked.truncated;
      if (walked.truncated)
        limitations.add("Data archive listing was truncated by max_entries.");
      const memberPaths = new Set<string>();
      for (const entry of walked.entries) {
        if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
        if (tvPackagePathTraverses(entry.path)) {
          limitations.add(WEBOS_LIMITATIONS.traversalMember(entry.path));
        }
        memberPaths.add(entry.path);
        const effectiveKind = entry.kind;

        contents.push({
          path: entry.path,
          bytes: entry.bytes,
          kind: effectiveKind,
          link_target: entry.linkTarget,
        });

        if (isTvInterestingMemberKind(effectiveKind)) {
          const withinLimit =
            entry.type === "file" &&
            entry.data.byteLength <= input.max_member_bytes;
          if (!withinLimit && entry.type === "file") {
            unreadableEntries += 1;
            limitations.add(
              "Hash unavailable for " +
                JSON.stringify(entry.path) +
                ": the member exceeds max_member_bytes=" +
                String(input.max_member_bytes) +
                ".",
            );
          }
          interestingItems.push({
            path: entry.path,
            kind: effectiveKind,
            bytes: withinLimit ? entry.data.byteLength : null,
            sha256: withinLimit ? sha256Hex(entry.data) : null,
          });
        }
      }

      const appinfo = readAppInfo(walked, memberPaths, input, limitations);
      appinfoResult = appinfo.appinfoResult;
      examinedManifestBytes += appinfo.examinedManifestBytes;
      unreadableEntries += appinfo.unreadableEntries;
    }
  } else {
    limitations.add(
      "No unique data archive is available; appinfo.json and data members were not read.",
    );
  }

  return {
    contents,
    interestingItems,
    totalEntries,
    truncated,
    appinfoResult,
    examinedManifestBytes,
    unreadableEntries,
  };
};

/** Parse an LG webOS .ipk ar archive into a bounded inspection report. */
export const parseWebosPackage = async (
  bytes: Uint8Array,
  input: InspectWebosPackageInput,
  signal?: AbortSignal,
  observe?: (partial: ParsedWebosArchive) => void,
): Promise<ParsedWebosArchive> => {
  if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
  const buf = bufferView(bytes);
  if (!matchesMagic(buf, DEB_AR_MAGIC)) {
    throw unrecognizedInput(
      WEBOS_PACKAGE_FORMAT,
      "Input does not start with the ar archive magic (!<arch>\\n).",
    );
  }

  const limitations = new Set<string>([
    WEBOS_LIMITATIONS.noExecution,
    WEBOS_LIMITATIONS.memberKinds,
  ]);
  const expansionBudget = new Budget(
    artifactExpansionBudgetBytes(buf.byteLength),
  );
  const metadataBudget = new Budget(input.max_metadata_bytes);

  const {
    arMembers,
    arTruncated,
    controlArchive,
    dataArchive,
    duplicateControl,
    duplicateData,
  } = readArMembers(buf, input, signal);

  if (arTruncated)
    limitations.add("ar member listing was truncated by max_entries.");
  if (duplicateControl)
    limitations.add("Duplicate control archives were not parsed.");
  if (duplicateData)
    limitations.add("Duplicate data archives were not parsed.");
  let retainedControl: WebosPackage["control"] = null;
  let retainedManifestBytes = 0;
  let retainedUnreadable = Number(duplicateControl) + Number(duplicateData);
  let retainedControlTruncated = false;
  const publishPartial = () =>
    observe?.({
      package_kind: "ipk",
      ar_members: [...arMembers],
      control: retainedControl,
      appinfo: null,
      contents: [],
      interesting_members: [],
      coverage: {
        status: "partial",
        entries: 0,
        total_entries: null,
        truncated: arTruncated || retainedControlTruncated,
        examined_manifest_bytes: retainedManifestBytes,
        unreadable_entries: retainedUnreadable,
        limitations: [
          ...limitations,
          "Data archive inspection has not completed; its contents remain unexamined.",
        ],
      },
    });
  publishPartial();

  const control = await readControlArchive(
    controlArchive,
    input,
    expansionBudget,
    metadataBudget,
    limitations,
    signal,
  );
  const { controlTruncated, controlResult } = control;
  let { examinedManifestBytes, unreadableEntries } = control;
  unreadableEntries += Number(duplicateControl) + Number(duplicateData);
  retainedControl = controlResult;
  retainedManifestBytes = examinedManifestBytes;
  retainedUnreadable = unreadableEntries;
  retainedControlTruncated = controlTruncated;
  publishPartial();

  const data = await readDataArchive(
    dataArchive,
    input,
    expansionBudget,
    metadataBudget,
    limitations,
    signal,
  );
  const { contents, interestingItems, totalEntries, truncated, appinfoResult } =
    data;
  examinedManifestBytes += data.examinedManifestBytes;
  unreadableEntries += data.unreadableEntries;

  const interestingList = boundedList(interestingItems, input.max_entries);
  const hasPartial =
    truncated ||
    arTruncated ||
    controlTruncated ||
    unreadableEntries > 0 ||
    controlResult === null ||
    appinfoResult === null ||
    !appinfoResult.well_formed;

  return {
    package_kind: "ipk",
    ar_members: arMembers,
    control: controlResult,
    appinfo: appinfoResult,
    contents,
    interesting_members: [...interestingList.items],
    coverage: {
      status: hasPartial ? "partial" : "complete",
      entries: contents.length,
      total_entries: totalEntries,
      truncated: truncated || arTruncated || controlTruncated,
      examined_manifest_bytes: examinedManifestBytes,
      unreadable_entries: unreadableEntries,
      limitations: [...limitations],
    },
  };
};
