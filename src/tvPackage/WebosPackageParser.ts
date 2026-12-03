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
} from "../domain/tarFormat.js";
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
const ZSTD_WINDOW_MAX_BYTES = 2 ** 27;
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
    const out = zstdDecompressSync(raw, {
      maxOutputLength: Math.min(budget.remaining, ZSTD_WINDOW_MAX_BYTES),
    });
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

const walkTarEntries = (
  tarBytes: Buffer,
  maxEntries: number,
): {
  readonly entries: TarEntryRecord[];
  readonly totalEntries: number;
  readonly truncated: boolean;
} => {
  const entries: TarEntryRecord[] = [];
  let totalEntries = 0;
  let offset = 0;
  let pendingLongName: string | null = null;

  while (offset + TAR_BLOCK_BYTES <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) break;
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
    if (dataEnd > tarBytes.byteLength) {
      throw malformedInput(
        WEBOS_PACKAGE_FORMAT,
        `Truncated tar entry data at offset ${String(offset)}.`,
      );
    }
    const data = tarBytes.subarray(dataStart, dataEnd);
    offset = dataStart + tarPaddedSize(dataSize);

    if (typeflag === TAR_TYPEFLAGS.gnuLongName) {
      pendingLongName =
        decodeUtf8PreservingBomOrNull(data)?.replace(/\0+$/u, "") ?? null;
      continue;
    }

    const combinedName =
      pendingLongName ??
      (rawPrefix && rawPrefix.length > 0
        ? `${rawPrefix}/${rawName ?? ""}`
        : (rawName ?? ""));
    pendingLongName = null;

    if (isTarDirectoryHeader(typeflag, combinedName)) {
      continue;
    }
    if (
      typeflag === TAR_TYPEFLAGS.paxLocal ||
      typeflag === TAR_TYPEFLAGS.paxGlobal
    ) {
      continue;
    }

    totalEntries += 1;
    if (entries.length < maxEntries) {
      entries.push({
        path: tvPackageLogicalPath(combinedName),
        bytes: sizeRaw ?? data.byteLength,
        typeflag,
        linkTarget: linkName && linkName.length > 0 ? linkName : null,
        data,
      });
    }
  }

  return {
    entries,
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

/** Parse an LG webOS .ipk ar archive into a bounded inspection report. */
export const parseWebosPackage = async (
  bytes: Uint8Array,
  input: InspectWebosPackageInput,
): Promise<ParsedWebosArchive> => {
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

  let offset = DEB_AR_MAGIC.byteLength;
  let nameTable: ArNameTable | null = null;
  const arMembers: WebosPackage["ar_members"] = [];
  let controlArchive: { name: string; data: Buffer } | null = null;
  let dataArchive: { name: string; data: Buffer } | null = null;

  while (offset + DEB_AR_HEADER_BYTES <= buf.byteLength) {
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

    let resolvedName: string;
    let payload = memberData;
    if (header.name.kind === "short") {
      resolvedName = header.name.value;
    } else if (header.name.kind === "gnu-reference") {
      if (nameTable === null) {
        throw malformedInput(
          WEBOS_PACKAGE_FORMAT,
          "ar member references GNU long-name table before // appeared.",
        );
      }
      const lookup = nameTable.resolve(
        header.name.offset,
        MAX_AR_MEMBER_NAME_BYTES,
      );
      if (!lookup.ok) {
        throw malformedInput(
          WEBOS_PACKAGE_FORMAT,
          `Invalid ar long-name reference at offset ${String(header.name.offset)}.`,
        );
      }
      resolvedName = decodeUtf8PreservingBomOrNull(lookup.value) ?? "";
    } else {
      const inlineLen = Math.min(header.name.length, memberData.byteLength);
      const inlineBytes = arInlineName(memberData.subarray(0, inlineLen));
      resolvedName =
        inlineBytes === null
          ? ""
          : (decodeUtf8PreservingBomOrNull(inlineBytes) ?? "");
      payload = memberData.subarray(inlineLen);
    }

    const role = debArMemberRole(resolvedName);
    arMembers.push({
      name: resolvedName,
      bytes: payload.byteLength,
      role,
    });
    if (role === "control" && controlArchive === null) {
      controlArchive = { name: resolvedName, data: payload };
    } else if (role === "data" && dataArchive === null) {
      dataArchive = { name: resolvedName, data: payload };
    }
  }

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
      const walked = walkTarEntries(controlTar, input.max_entries);
      const controlEntry = walked.entries.find(
        (entry) => entry.path === "control" || entry.path.endsWith("/control"),
      );
      if (controlEntry === undefined) {
        limitations.add(WEBOS_LIMITATIONS.noControl);
      } else if (controlEntry.data.byteLength <= input.max_manifest_bytes) {
        examinedManifestBytes += controlEntry.data.byteLength;
        const controlText = decodeUtf8PreservingBomOrNull(controlEntry.data);
        if (controlText !== null) {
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
      const walked = walkTarEntries(dataTar, input.max_entries);
      totalEntries = walked.totalEntries;
      truncated = walked.truncated;
      const memberPaths = new Set<string>();
      for (const entry of walked.entries) {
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
          const withinLimit = entry.data.byteLength <= input.max_member_bytes;
          interestingItems.push({
            path: entry.path,
            kind: effectiveKind,
            bytes: withinLimit ? entry.data.byteLength : null,
            sha256: withinLimit ? sha256Hex(entry.data) : null,
          });
        }
      }

      const appInfoEntry = walked.entries.find(
        (entry) =>
          entry.path === "appinfo.json" || entry.path.endsWith("/appinfo.json"),
      );
      if (appInfoEntry === undefined) {
        limitations.add(WEBOS_LIMITATIONS.noAppInfo);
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
        const jsonText = decodeUtf8PreservingBomOrNull(appInfoEntry.data);
        let parsed: unknown = null;
        let wellFormed = false;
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
              if (isRecord(parsed)) {
                wellFormed = true;
              }
            } catch {
              wellFormed = false;
            }
          }
        }
        if (!wellFormed || !isRecord(parsed)) {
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
              resolvedMain === null ? null : memberPaths.has(resolvedMain),
            title: stringField(parsed, "title"),
            required_permissions: stringArrayField(
              parsed,
              "requiredPermissions",
            ),
            services: stringArrayField(parsed, "services"),
          };
        }
      }
    }
  }

  const interestingList = boundedList(interestingItems, input.max_entries);
  const hasPartial =
    truncated ||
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
      truncated,
      examined_manifest_bytes: examinedManifestBytes,
      unreadable_entries: unreadableEntries,
      limitations: [...limitations],
    },
  };
};
