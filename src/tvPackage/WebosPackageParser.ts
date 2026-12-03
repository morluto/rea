import { posix } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { ArNameTable, arInlineName, readArHeader } from "../domain/arFormat.js";
import {
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  debArMemberRole,
} from "../domain/deb/debPackage.js";
import { gunzip, isGzip } from "../domain/desktop/gzipDocument.js";
import {
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  isTarDirectoryHeader,
  isZeroBlock,
  parseTarNumber,
  tarHeaderChecksumMatches,
  tarPaddedSize,
  tarStoredDataBytes,
  walkPaxRecords,
} from "../domain/tarFormat.js";
import { cancelledBy } from "../domain/analysisErrorCore.js";
import { countJsonValues } from "../domain/jsonValue.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { boundedList } from "../domain/boundedList.js";
import {
  decodeLimit,
  malformedInput,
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
  readonly typeflag: number;
  readonly linkTarget: string | null;
  readonly data: Buffer;
}

const decompressTarMember = async (
  name: string,
  raw: Buffer,
  budget: Budget,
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
  if (lower.endsWith(".tar.gz") || isGzip(raw)) {
    const result = gunzip(raw, budget.remaining);
    if (!result.ok) {
      if (result.error === "too_large")
        throw decodeLimit(
          WEBOS_PACKAGE_FORMAT,
          "Expanded tar.gz exceeds archive budget.",
          { name: "max_expansion_bytes", maximum: budget.maximum },
        );
      throw malformedInput(WEBOS_PACKAGE_FORMAT, "Unreadable tar.gz archive.");
    }
    const out = result.value;
    budget.charge(out.byteLength, () =>
      decodeLimit(
        WEBOS_PACKAGE_FORMAT,
        "Expanded tar.gz exceeds archive budget.",
        {
          name: "max_expansion_bytes",
          maximum: budget.maximum,
        },
      ),
    );
    return Buffer.from(out);
  }
  if (
    lower.endsWith(".tar.zst") ||
    (raw.byteLength >= 4 && raw.subarray(0, 4).equals(ZSTD_MAGIC))
  ) {
    let out: Buffer;
    try {
      out = zstdDecompressSync(raw, {
        maxOutputLength: budget.remaining,
      });
    } catch (cause: unknown) {
      if (
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        cause.code === "ERR_BUFFER_TOO_LARGE"
      )
        throw decodeLimit(
          WEBOS_PACKAGE_FORMAT,
          "Expanded tar.zst exceeds archive budget.",
          {
            name: "max_expansion_bytes",
            maximum: budget.maximum,
          },
          { cause },
        );
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        "Unreadable tar.zst archive.",
        { cause },
      );
    }
    budget.charge(out.byteLength, () =>
      decodeLimit(
        WEBOS_PACKAGE_FORMAT,
        "Expanded tar.zst exceeds archive budget.",
        {
          name: "max_expansion_bytes",
          maximum: budget.maximum,
        },
      ),
    );
    return Buffer.from(out);
  }
  return null;
};

const readTarEntry = (tarBytes: Buffer, offset: number, header: Buffer) => {
  if (!tarHeaderChecksumMatches(header)) {
    throw malformedInput(
      WEBOS_PACKAGE_FORMAT,
      `Invalid tar header checksum at offset ${String(offset)}.`,
    );
  }

  const parsedSize = parseTarNumber(header.subarray(124, 136));
  if (
    parsedSize === undefined ||
    parsedSize < 0n ||
    parsedSize > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw malformedInput(WEBOS_PACKAGE_FORMAT, "Invalid tar entry size.");
  const sizeRaw = Number(parsedSize);
  const typeflag = header[156] ?? 0;
  const nameField = header.subarray(0, 100);
  const nameEnd = nameField.indexOf(0);
  const rawName = decodeUtf8PreservingBomOrNull(
    nameField.subarray(0, nameEnd === -1 ? 100 : nameEnd),
  );
  const prefixField = header.subarray(345, 500);
  const prefixEnd = prefixField.indexOf(0);
  const rawPrefix = decodeUtf8PreservingBomOrNull(
    prefixField.subarray(0, prefixEnd === -1 ? 155 : prefixEnd),
  );
  const linkField = header.subarray(157, 257);
  const linkEnd = linkField.indexOf(0);
  const linkName = decodeUtf8PreservingBomOrNull(
    linkField.subarray(0, linkEnd === -1 ? 100 : linkEnd),
  );

  const dataSize = tarStoredDataBytes(typeflag, rawName ?? "", sizeRaw);
  const dataStart = offset + TAR_BLOCK_BYTES;
  const dataEnd = dataStart + dataSize;
  if (dataStart + tarPaddedSize(dataSize) > tarBytes.byteLength) {
    throw malformedInput(
      WEBOS_PACKAGE_FORMAT,
      `Truncated tar entry data at offset ${String(offset)}.`,
    );
  }
  const data = tarBytes.subarray(dataStart, dataEnd);
  const nextOffset = dataStart + tarPaddedSize(dataSize);

  return { sizeRaw, typeflag, rawName, rawPrefix, linkName, data, nextOffset };
};

const readPaxHeader = (
  data: Buffer,
  typeflag: number,
  globalPax: Partial<Record<"path" | "linkpath", string>>,
  localPax: Partial<Record<"path" | "linkpath", string>>,
) => {
  const target = typeflag === TAR_TYPEFLAGS.paxGlobal ? globalPax : localPax;
  let invalidValue = false;
  const error = walkPaxRecords(data, (keyBytes, valueBytes) => {
    const key = Buffer.from(keyBytes).toString("utf8");
    if (key !== "path" && key !== "linkpath") return;
    const value = decodeUtf8PreservingBomOrNull(valueBytes);
    if (value === null) {
      invalidValue = true;
      return;
    }
    if (typeflag === TAR_TYPEFLAGS.paxGlobal && value === "")
      delete target[key];
    else target[key] = value;
  });
  if (error !== undefined || invalidValue)
    throw malformedInput(WEBOS_PACKAGE_FORMAT, "Invalid PAX extended header.");
};

const validateTarEnd = (tarBytes: Buffer, offset: number): void => {
  if (
    offset + 2 * TAR_BLOCK_BYTES > tarBytes.byteLength ||
    !isZeroBlock(
      tarBytes.subarray(offset + TAR_BLOCK_BYTES, offset + 2 * TAR_BLOCK_BYTES),
    )
  )
    throw malformedInput(
      WEBOS_PACKAGE_FORMAT,
      "Truncated tar end-of-archive markers.",
    );
};

const tarEntryNames = (
  rawName: string | null,
  rawPrefix: string | null,
  linkName: string | null,
  pendingLongName: string | null,
  globalPax: Partial<Record<"path" | "linkpath", string>>,
  localPax: Partial<Record<"path" | "linkpath", string>>,
) => {
  const combinedName =
    localPax.path ??
    globalPax.path ??
    pendingLongName ??
    (rawPrefix && rawPrefix.length > 0
      ? `${rawPrefix}/${rawName ?? ""}`
      : (rawName ?? ""));
  const effectiveLink = localPax.linkpath ?? globalPax.linkpath ?? linkName;
  return { combinedName, effectiveLink };
};

const walkTarEntries = (
  tarBytes: Buffer,
  maxEntries: number,
  manifestName: string,
  signal?: AbortSignal,
): {
  readonly entries: TarEntryRecord[];
  readonly totalEntries: number;
  readonly truncated: boolean;
  readonly manifests: TarEntryRecord[];
  readonly duplicateManifests: boolean;
  readonly manifestBeyondLimit: boolean;
} => {
  if (tarBytes.byteLength % TAR_BLOCK_BYTES !== 0)
    throw malformedInput(
      WEBOS_PACKAGE_FORMAT,
      "Truncated tar header or padding.",
    );
  const entries: TarEntryRecord[] = [];
  let totalEntries = 0;
  let offset = 0;
  let pendingLongName: string | null = null;
  const globalPax: Partial<Record<"path" | "linkpath", string>> = {};
  let localPax: Partial<Record<"path" | "linkpath", string>> = {};
  const manifests: TarEntryRecord[] = [];
  let manifestCount = 0;
  let ended = false;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.byteLength) {
    if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) {
      validateTarEnd(tarBytes, offset);
      ended = true;
      break;
    }
    const {
      sizeRaw,
      typeflag,
      rawName,
      rawPrefix,
      linkName,
      data,
      nextOffset,
    } = readTarEntry(tarBytes, offset, header);
    offset = nextOffset;

    if (typeflag === TAR_TYPEFLAGS.gnuLongName) {
      pendingLongName =
        decodeUtf8PreservingBomOrNull(data)?.replace(/\0+$/u, "") ?? null;
      continue;
    }

    if (
      typeflag === TAR_TYPEFLAGS.paxLocal ||
      typeflag === TAR_TYPEFLAGS.paxGlobal
    ) {
      readPaxHeader(data, typeflag, globalPax, localPax);
      continue;
    }

    const { combinedName, effectiveLink } = tarEntryNames(
      rawName,
      rawPrefix,
      linkName,
      pendingLongName,
      globalPax,
      localPax,
    );
    pendingLongName = null;
    localPax = {};
    const entry: TarEntryRecord = {
      path: tvPackageLogicalPath(combinedName),
      bytes: sizeRaw,
      typeflag,
      linkTarget: effectiveLink || null,
      data,
    };
    if (isTarDirectoryHeader(typeflag, combinedName)) continue;
    totalEntries += 1;
    if (
      entry.path === manifestName ||
      entry.path.endsWith(`/${manifestName}`)
    ) {
      manifestCount += 1;
      if (totalEntries <= maxEntries && manifests.length === 0)
        manifests.push(entry);
    }
    if (entries.length < maxEntries) entries.push(entry);
  }
  if (!ended)
    throw malformedInput(
      WEBOS_PACKAGE_FORMAT,
      "Truncated tar header or missing end-of-archive markers.",
    );

  return {
    entries,
    manifests,
    duplicateManifests: manifestCount > 1,
    manifestBeyondLimit: manifestCount > 0 && manifests.length === 0,
    totalEntries,
    truncated: totalEntries > maxEntries,
  };
};

const parseControlFields = (text: string): Map<string, string> => {
  const fields = new Map<string, string>();
  let currentKey: string | null = null;
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine.trim().length === 0) break;
    if (/^[ \t]/u.test(rawLine) && currentKey !== null) {
      fields.set(
        currentKey,
        `${fields.get(currentKey) ?? ""}\n${rawLine.trim()}`,
      );
      continue;
    }
    const colon = rawLine.indexOf(":");
    if (colon > 0) {
      currentKey = rawLine.slice(0, colon).trim().toLowerCase();
      fields.set(currentKey, rawLine.slice(colon + 1).trim());
    }
  }
  return fields;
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
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        `Invalid ar long-name reference at offset ${String(name.offset)}.`,
      );
    }
    resolvedName = decodeUtf8PreservingBomOrNull(lookup.value) ?? "";
  } else {
    const inlineLen = Math.min(name.length, memberData.byteLength);
    const inlineBytes = arInlineName(memberData.subarray(0, inlineLen));
    resolvedName =
      inlineBytes === null
        ? ""
        : (decodeUtf8PreservingBomOrNull(inlineBytes) ?? "");
    payload = memberData.subarray(inlineLen);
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
        signal,
      );
      controlTruncated = walked.truncated;
      if (walked.truncated)
        limitations.add(
          "Control archive listing was truncated by max_entries.",
        );
      const controlEntry = walked.manifests[0];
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
      } else if (
        controlEntry.typeflag !== 0 &&
        controlEntry.typeflag !== TAR_TYPEFLAGS.regular[0]
      ) {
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
          const fields = parseControlFields(controlText);
          controlResult = {
            present: true,
            path: controlEntry.path,
            package: fields.get("package") ?? null,
            version: fields.get("version") ?? null,
            architecture: fields.get("architecture") ?? null,
            maintainer: fields.get("maintainer") ?? null,
            description: fields.get("description") ?? null,
          };
        }
      }
    }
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
  const appInfoEntry = walked.manifests[0];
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
  } else if (
    appInfoEntry.typeflag !== 0 &&
    appInfoEntry.typeflag !== TAR_TYPEFLAGS.regular[0]
  ) {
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
  limitations: Set<string>,
  signal?: AbortSignal,
) => {
  let examinedManifestBytes = 0;
  let unreadableEntries = 0;
  const contents: WebosPackage["contents"] = [];
  const interestingItems: WebosPackage["interesting_members"][number][] = [];
  let totalEntries = 0;
  let truncated = false;
  let appinfoResult: WebosPackage["appinfo"] = null;

  if (dataArchive !== null) {
    const dataTar = await decompressTarMember(
      dataArchive.name,
      dataArchive.data,
      expansionBudget,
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
        signal,
      );
      totalEntries = walked.totalEntries;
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
        const pathKind = tvPackagePathKind(entry.path);
        const effectiveKind: TvMemberKind =
          entry.data.byteLength > 0 && pathKind === "unknown"
            ? tvMemberMagicKind(entry.data, pathKind)
            : pathKind;

        contents.push({
          path: entry.path,
          bytes: entry.bytes,
          kind: effectiveKind,
          link_target: entry.linkTarget,
        });

        if (isTvInterestingMemberKind(effectiveKind)) {
          const withinLimit =
            (entry.typeflag === 0 ||
              entry.typeflag === TAR_TYPEFLAGS.regular[0]) &&
            entry.data.byteLength <= input.max_member_bytes;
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
): Promise<ParsedWebosArchive> => {
  if (signal?.aborted) throw cancelledBy("inspect_webos_package", signal);
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buf.byteLength < DEB_AR_MAGIC.byteLength ||
    !buf.subarray(0, DEB_AR_MAGIC.byteLength).equals(DEB_AR_MAGIC)
  ) {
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
  const control = await readControlArchive(
    controlArchive,
    input,
    expansionBudget,
    limitations,
    signal,
  );
  const { controlTruncated, controlResult } = control;
  let { examinedManifestBytes, unreadableEntries } = control;
  unreadableEntries += Number(duplicateControl) + Number(duplicateData);

  const data = await readDataArchive(
    dataArchive,
    input,
    expansionBudget,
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
