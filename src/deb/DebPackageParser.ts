import { throwIfCancelled } from "../domain/throwIfCancelled.js";
import { reportedSystemCode } from "../kernel/reportedSystemCode.js";
import { trimTrailing } from "../kernel/trimEdges.js";
import { matchesMagic } from "../domain/binaryContainer.js";
import {
  ArNameTable,
  readArMember,
  type ArHeader,
} from "../domain/arFormat.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import {
  AnalysisCancelledError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { redactRecordedTransportUrl } from "../domain/recordedTransportUrl.js";
import {
  isTarDirectoryHeader,
  isTarExtensionTypeflag,
  isZeroBlock,
  readTarHeaderFields,
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  TarExtensionState,
  tarPaddedSize,
  tarSafeByteCount,
  tarSafeNonNegativeInt,
  tarStoredDataBytes,
  walkPaxRecords,
} from "../domain/tarFormat.js";
import { constants, gunzipSync, zstdDecompressSync } from "node:zlib";

import { isGzip } from "../domain/desktop/gzipDocument.js";
import { deb822Paragraphs } from "../domain/desktop/aptRepositories.js";
import {
  countDebianRelationshipItems,
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  DEB_CONTROL_RELATIONSHIP_NAMES,
  DEB_MAINTAINER_SCRIPTS,
  DEB_RELATIONSHIP_FIELDS,
  debArchiveCompressionFromName,
  debArMemberRole,
  MAX_DEB_RELATIONSHIP_ALTERNATIVES,
  parseDebianRelationshipField,
  parseDebianVersion,
  type DebArMember,
  type DebControl,
  type DebPackage,
  type DebPackageIssue,
  type DebTarEntry,
  type InspectDebPackageInput,
} from "../domain/deb/debPackage.js";
import {
  DebPackageAllowanceFailure,
  DebPackageCapacityFailure,
  DebPackageFormatFailure,
} from "./DebPackage.errors.js";
import { decodeXz, hasXzMagic } from "./xzDecoder.js";

type DebPackageReadFailure =
  | DebPackageFormatFailure
  | DebPackageCapacityFailure
  | DebPackageAllowanceFailure;

const AR_MAGIC = DEB_AR_MAGIC;
const AR_HEADER = DEB_AR_HEADER_BYTES;
const MAX_AR_MEMBER_NAME_BYTES = 4096;
const memberNameTooLong = (length: number): DebPackageAllowanceFailure =>
  new DebPackageAllowanceFailure(
    "ar_member_name_bytes",
    MAX_AR_MEMBER_NAME_BYTES,
    `ar member name of ${String(length)} bytes exceeds the ${String(MAX_AR_MEMBER_NAME_BYTES)}-byte name limit.`,
  );

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const BZ2_MAGIC = Buffer.from("BZh", "ascii");
const ZSTD_WINDOW_LOG_MAX = 27;
const ZSTD_WINDOW_MAX_BYTES = 2 ** ZSTD_WINDOW_LOG_MAX;

export const DEB_PACKAGE_LIMITATIONS = {
  readOnly:
    "This workflow reads the .deb ar container and its control/data tars without installing the package or running maintainer scripts.",
  noSignatures: "Package signatures (debsig/dpkg-sig) are not verified.",
  noScriptText:
    "Maintainer-script text is not returned; only the interpreter line and byte length are observed.",
  md5NoHash:
    "md5sums cross-check compares listed paths to the data inventory and does not hash file contents.",
} as const;

const BASE_LIMITATIONS = [
  DEB_PACKAGE_LIMITATIONS.readOnly,
  DEB_PACKAGE_LIMITATIONS.noSignatures,
  DEB_PACKAGE_LIMITATIONS.noScriptText,
  DEB_PACKAGE_LIMITATIONS.md5NoHash,
] as const;

const OPERATION = "inspect_deb_package";

const nonempty = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

const UTF8_LENIENT = new TextDecoder("utf-8", { ignoreBOM: true });

const tarValueText = (
  bytes: Uint8Array,
): { readonly text: string; readonly undecodable: boolean } => {
  const strict = decodeUtf8PreservingBomOrNull(bytes);
  return strict === null
    ? { text: UTF8_LENIENT.decode(bytes), undecodable: true }
    : { text: strict, undecodable: false };
};

const parseDecimal = (text: string): number | null => {
  const trimmed = text.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
};

const tarType = (flag: number): DebTarEntry["type"] => {
  if ((TAR_TYPEFLAGS.regular as readonly number[]).includes(flag))
    return "file";
  switch (flag) {
    case TAR_TYPEFLAGS.hardLink:
      return "hardlink";
    case TAR_TYPEFLAGS.symlink:
      return "symlink";
    case TAR_TYPEFLAGS.characterDevice:
      return "character";
    case TAR_TYPEFLAGS.blockDevice:
      return "block";
    case TAR_TYPEFLAGS.directory:
      return "directory";
    case TAR_TYPEFLAGS.fifo:
      return "fifo";
    default:
      return "unknown";
  }
};

export const unreadableRelationshipsDetail = (
  field: string,
  count: number,
  first: string,
): string =>
  `${field} has ${String(count)} unreadable alternative(s); the first is ${JSON.stringify(first)}.`;

export const undecodableTarNamesLimitation = (count: number): string =>
  `${String(count)} tar entry names or link targets are not UTF-8; they are shown with U+FFFD replacements and may not match md5sums.`;

const MAX_TAR_EXTENSION_HEADERS = 8;

const PAX_KEYS = [
  "path",
  "linkpath",
  "size",
  "uid",
  "gid",
  "uname",
  "gname",
] as const;

const GLOBAL_PAX_TEXT_KEYS = ["path", "linkpath", "uname", "gname"] as const;

const logicalTarPath = (name: string): string =>
  trimTrailing(
    name.replace(/^(?:\.\/)+/u, ""),
    (character) => character === "/",
  );

type ParsedArMember = DebArMember & { readonly bytes: Uint8Array };

type ArParse = {
  readonly members: ParsedArMember[];
  readonly error?: DebPackageReadFailure;
};

const arNameFailure = (
  kind: ArHeader["name"]["kind"],
  failure: "missing-table" | "reference" | "encoding",
): string =>
  failure === "missing-table"
    ? "GNU ar long name refers to a missing string table."
    : failure === "reference"
      ? "Invalid GNU ar name reference."
      : kind === "bsd-inline"
        ? "BSD ar name is empty, not valid UTF-8, or contains an interior NUL."
        : kind === "gnu-reference"
          ? "GNU ar name is empty, not valid UTF-8, or contains a NUL."
          : "ar name is empty, not valid UTF-8, or contains a NUL.";

const parseArMembers = async (
  bytes: Uint8Array,
  maxMembers: number,
): Promise<ArParse> => {
  if (
    bytes.length === AR_MAGIC.length - 1 &&
    AR_MAGIC.subarray(0, bytes.length).equals(bytes)
  )
    throw new DebPackageFormatFailure(
      "truncated",
      `Debian ar magic is truncated: needs ${String(AR_MAGIC.length)} bytes; the file holds ${String(bytes.length)}.`,
    );
  if (
    bytes.length < AR_MAGIC.length ||
    !bytes.subarray(0, AR_MAGIC.length).every((byte, i) => byte === AR_MAGIC[i])
  )
    throw new DebPackageFormatFailure(
      "malformed",
      "File does not begin with Debian ar magic !<arch>\\n.",
    );
  const members: ParsedArMember[] = [];
  const formatFailure = (
    kind: "malformed" | "truncated",
    detail: string,
  ): ArParse => ({ members, error: new DebPackageFormatFailure(kind, detail) });
  const read = (start: number, length: number) =>
    Buffer.from(bytes.subarray(start, start + length));
  let offset = AR_MAGIC.length;
  let stringTable: ArNameTable | undefined;
  while (offset < bytes.length) {
    const step = await readArMember(read, bytes.length, offset, {
      archiveKind: "regular",
      nameTable: stringTable,
      maxNameBytes: MAX_AR_MEMBER_NAME_BYTES,
    });
    if (!step.ok) {
      const failure = step.error;
      if (failure.kind === "truncated-header") {
        if (isZeroBlock(bytes.subarray(offset))) break;
        return formatFailure(
          "truncated",
          "ar member header extends past the end of the file.",
        );
      }
      if (failure.kind === "header")
        return formatFailure("malformed", `Invalid ar ${failure.reason}.`);
      if (failure.kind === "name-limit")
        return { members, error: memberNameTooLong(failure.required) };
      if (failure.kind === "inline-name-bounds")
        return failure.length > MAX_AR_MEMBER_NAME_BYTES
          ? { members, error: memberNameTooLong(failure.length) }
          : formatFailure(
              "truncated",
              "BSD ar long name extends past the end of the file.",
            );
      return formatFailure("malformed", "BSD ar long name length is invalid.");
    }
    const { header, dataOffset: dataStart, dataSize } = step.value;
    if (!step.value.name.ok)
      return formatFailure(
        "malformed",
        arNameFailure(header.name.kind, step.value.name.error),
      );
    const name = step.value.name.value;
    const { size } = header;
    if (header.name.kind === "gnu-table") {
      if (size > bytes.length - dataStart)
        return formatFailure(
          "truncated",
          "GNU ar string table extends past the end of the file.",
        );
      stringTable = new ArNameTable(read(dataStart, size));
    }
    if (dataStart + dataSize > bytes.length)
      return formatFailure(
        "truncated",
        `ar member ${name} declares ${String(dataSize)} bytes past the end of the file.`,
      );
    const memberEnd = offset + AR_HEADER + size;
    const nextOffset = memberEnd + (size % 2);
    if (nextOffset > bytes.length)
      return formatFailure(
        "truncated",
        `ar member ${name} is missing its padding byte at the end of the file.`,
      );
    if (members.length >= maxMembers)
      return {
        members,
        error: new DebPackageCapacityFailure(
          "max_ar_members",
          maxMembers,
          `ar member count exceeds the selected max_ar_members budget of ${String(maxMembers)}.`,
        ),
      };
    const payload = bytes.subarray(dataStart, dataStart + dataSize);
    const role = debArMemberRole(name);
    members.push({
      name,
      role,
      size: dataSize,
      offset: dataStart,
      compression:
        role === "control" || role === "data"
          ? debArchiveCompressionFromName(name)
          : null,
      bytes: payload,
    });
    offset = nextOffset;
  }
  return { members };
};

type TarParse = {
  readonly entries: DebTarEntry[];
  readonly error?: DebPackageReadFailure;
  readonly undecodableNames: number;
  readonly trailingNonZeroBytes: number;
};

type PaxKey = (typeof PAX_KEYS)[number];

const PAX_KEY_SET: ReadonlySet<string> = new Set(PAX_KEYS);

const isPaxKey = (key: string): key is PaxKey => PAX_KEY_SET.has(key);

const sparseTarFailure = (memberName: string, offset: number) =>
  new DebPackageFormatFailure(
    "unsupported",
    `${memberName} has a GNU sparse entry at offset ${String(offset)}; this reader does not expand sparse files.`,
  );

const parseTar = (
  bytes: Uint8Array,
  maxEntries: number,
  memberName: string,
  byteBudget: {
    readonly resource: "max_control_bytes" | "max_data_bytes";
    readonly maximum: number;
  },
  fileBodies?: Map<string, Uint8Array>,
): TarParse => {
  const entries: DebTarEntry[] = [];
  const result = {
    entries,
    undecodableNames: 0,
    trailingNonZeroBytes: 0,
  };
  let offset = 0;
  const extensions = new TarExtensionState();
  let extensionHeaders = 0;
  const finish = (): TarParse =>
    extensions.pendingPerFileOffset === undefined
      ? result
      : {
          ...result,
          error: new DebPackageFormatFailure(
            "malformed",
            `Tar per-file extension at offset ${String(extensions.pendingPerFileOffset)} in ${memberName} has no following member.`,
          ),
        };
  let charged = bytes.length;
  while (offset + TAR_BLOCK_BYTES <= bytes.length) {
    const parsed = readTarHeaderFields(
      bytes.subarray(offset, offset + TAR_BLOCK_BYTES),
    );
    if (parsed.state === "zero") {
      for (const byte of bytes.subarray(offset + TAR_BLOCK_BYTES))
        if (byte !== 0) result.trailingNonZeroBytes += 1;
      return finish();
    }
    if (parsed.state === "invalid")
      return {
        ...result,
        error: new DebPackageFormatFailure(
          "malformed",
          `tar header checksum failed in ${memberName} at offset ${String(offset)}.`,
        ),
      };
    const { header } = parsed;
    const typeFlag = header.typeflag;
    if (typeFlag === TAR_TYPEFLAGS.gnuSparse)
      return {
        ...result,
        error: sparseTarFailure(memberName, offset),
      };
    const extension = isTarExtensionTypeflag(typeFlag);
    if (extensions.isRepeatedPerFileExtension(typeFlag))
      return {
        ...result,
        error: new DebPackageFormatFailure(
          "malformed",
          `Tar per-file extension at offset ${String(offset)} in ${memberName} follows another of the same type before its member.`,
        ),
      };
    const declaredSize = extensions.resolveDeclaredSize(typeFlag, header.size);
    const size = declaredSize.ok ? tarSafeByteCount(declaredSize.value) : null;
    if (!declaredSize.ok || size === null) {
      const paxSizeFailure = declaredSize.ok
        ? declaredSize.source === "pax"
        : declaredSize.error === "invalid-pax-size";
      return {
        ...result,
        error: new DebPackageFormatFailure(
          "malformed",
          paxSizeFailure
            ? `PAX size record is not a decimal byte count in ${memberName} at offset ${String(offset)}.`
            : `tar size field is unreadable in ${memberName} at offset ${String(offset)}.`,
        ),
      };
    }
    const headerName = tarValueText(header.name);
    const longName =
      extensions.longName === undefined
        ? undefined
        : tarValueText(extensions.longName);
    const paxPath = extensions.paxValue("path");
    const rawPath = paxPath ?? longName?.text ?? headerName.text;
    const storedSize = extension
      ? size
      : tarStoredDataBytes(typeFlag, rawPath, size);
    const dataStart = offset + TAR_BLOCK_BYTES;
    if (dataStart + storedSize > bytes.length)
      return {
        ...result,
        error: new DebPackageFormatFailure(
          "truncated",
          `tar member in ${memberName} extends past the end of the archive.`,
        ),
      };
    const payload = bytes.subarray(dataStart, dataStart + storedSize);
    if (extension) {
      extensionHeaders += 1;
      if (extensionHeaders > MAX_TAR_EXTENSION_HEADERS)
        return {
          ...result,
          error: new DebPackageAllowanceFailure(
            "tar_extension_headers",
            MAX_TAR_EXTENSION_HEADERS,
            `${memberName} has more than ${String(MAX_TAR_EXTENSION_HEADERS)} extension headers before an entry at offset ${String(offset)}.`,
          ),
        };
      if (
        typeFlag === TAR_TYPEFLAGS.gnuLongName ||
        typeFlag === TAR_TYPEFLAGS.gnuLongLink
      ) {
        extensions.applyGnuLong(typeFlag, payload, offset);
        offset = dataStart + tarPaddedSize(size);
        continue;
      }
      const fields = new Map<string, string>();
      const undecodable = new Set<string>();
      let sparse = false;
      const paxError = walkPaxRecords(payload, (keyBytes, valueBytes) => {
        const key = Buffer.from(keyBytes).toString("utf8");
        if (key.startsWith("GNU.sparse.")) sparse = true;
        if (!isPaxKey(key)) return;
        const decoded = tarValueText(valueBytes);
        fields.set(key, decoded.text);
        if (decoded.undecodable) undecodable.add(key);
        else undecodable.delete(key);
      });
      if (paxError !== undefined)
        return {
          ...result,
          error: new DebPackageFormatFailure(
            "malformed",
            `PAX extended header in ${memberName} at offset ${String(offset)} has an unreadable record at byte ${String(paxError.offset)}.`,
          ),
        };
      if (sparse)
        return {
          ...result,
          error: sparseTarFailure(memberName, offset),
        };
      if (typeFlag === TAR_TYPEFLAGS.paxGlobal)
        extensions.applyGlobalPax(fields, undecodable);
      else extensions.applyLocalPax(fields, offset, undecodable);
      offset = dataStart + tarPaddedSize(size);
      continue;
    }
    if (entries.length >= maxEntries)
      return {
        ...result,
        error: new DebPackageCapacityFailure(
          memberName.startsWith("control")
            ? "max_control_entries"
            : "max_data_entries",
          maxEntries,
          `tar entry count in ${memberName} exceeds the selected budget of ${String(maxEntries)}.`,
        ),
      };
    for (const key of GLOBAL_PAX_TEXT_KEYS) {
      const inherited = extensions.inheritedGlobalValue(key);
      if (inherited !== undefined) charged += inherited.length;
    }
    if (charged > byteBudget.maximum)
      return {
        ...result,
        error: new DebPackageCapacityFailure(
          byteBudget.resource,
          byteBudget.maximum,
          `global PAX text repeated into ${memberName} entries exceeds the selected ${byteBudget.resource} budget of ${String(byteBudget.maximum)} at offset ${String(offset)}.`,
        ),
      };
    const path = logicalTarPath(rawPath);
    const headerLink = tarValueText(header.linkname);
    const longLink =
      extensions.longLink === undefined
        ? undefined
        : tarValueText(extensions.longLink);
    const paxLink = extensions.paxValue("linkpath");
    const linkText = paxLink ?? longLink?.text ?? headerLink.text;
    const link = linkText.length === 0 ? null : linkText;
    const nameUndecodable =
      paxPath !== undefined
        ? extensions.isPaxNonUtf8("path")
        : (longName?.undecodable ?? headerName.undecodable);
    const linkUndecodable =
      paxLink !== undefined
        ? extensions.isPaxNonUtf8("linkpath")
        : (longLink?.undecodable ?? headerLink.undecodable);
    if (nameUndecodable || linkUndecodable) result.undecodableNames += 1;
    const mode = tarSafeNonNegativeInt(header.mode);
    const uid =
      tarSafeNonNegativeInt(extensions.resolveUid(undefined)) ??
      tarSafeNonNegativeInt(header.uid);
    const gid =
      tarSafeNonNegativeInt(extensions.resolveGid(undefined)) ??
      tarSafeNonNegativeInt(header.gid);
    const user = nonempty(
      extensions.paxValue("uname") ?? tarValueText(header.uname).text,
    );
    const group = nonempty(
      extensions.paxValue("gname") ?? tarValueText(header.gname).text,
    );
    const type = isTarDirectoryHeader(typeFlag, rawPath)
      ? "directory"
      : tarType(typeFlag);
    entries.push({
      path: path.length === 0 ? "." : path,
      type,
      mode: mode === null ? null : mode.toString(8).padStart(4, "0"),
      size: storedSize,
      uid,
      gid,
      user,
      group,
      link_target: type === "symlink" || type === "hardlink" ? link : null,
    });
    if (type === "file")
      fileBodies?.set(path.length === 0 ? "." : path, payload);
    extensions.consumeMember();
    extensionHeaders = 0;
    offset = dataStart + tarPaddedSize(storedSize);
  }
  if (offset !== bytes.length)
    return {
      ...result,
      error: new DebPackageFormatFailure(
        "truncated",
        `${memberName} ends inside a tar block at offset ${String(Math.min(offset, bytes.length))}.`,
      ),
    };
  return finish();
};

const detectCompression = (
  name: string,
  bytes: Uint8Array,
): DebArMember["compression"] => {
  const fromName = debArchiveCompressionFromName(name);
  if (fromName !== "unknown" && fromName !== "none") return fromName;
  if (isGzip(bytes)) return "gzip";
  if (matchesMagic(bytes, ZSTD_MAGIC)) return "zstd";
  if (hasXzMagic(bytes)) return "xz";
  if (matchesMagic(bytes, BZ2_MAGIC)) return "bzip2";
  return fromName === "none" ? "none" : "unknown";
};

const expandArchive = async (
  member: ParsedArMember,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  throwIfCancelled(OPERATION, signal);
  const compression = detectCompression(member.name, member.bytes);
  const resource =
    member.role === "control" ? "max_control_bytes" : "max_data_bytes";
  const oversize = (expanded: boolean) =>
    new DebPackageCapacityFailure(
      resource,
      limit,
      `${member.name} ${expanded ? "expands past" : "exceeds"} the selected ${resource} budget of ${String(limit)}.`,
    );
  if (compression === "bzip2" || compression === "lzma")
    throw new DebPackageFormatFailure(
      "unsupported",
      `${member.name} is ${compression}-compressed; this reader has no ${compression} decoder.`,
    );
  if (compression === "xz") {
    const decoded = await decodeXz(member.bytes, limit, signal);
    if (!decoded.ok) {
      if (decoded.error.kind === "too_large") throw oversize(true);
      if (decoded.error.kind === "dictionary_too_large")
        throw new DebPackageAllowanceFailure(
          "xz_dictionary_bytes",
          decoded.error.maximum,
          `${member.name} requires an XZ LZMA2 dictionary of ${String(decoded.error.dictionaryBytes)} bytes, above the fixed ${String(decoded.error.maximum / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
        );
      if (decoded.error.kind === "unavailable")
        throw new DebPackageFormatFailure(
          "unsupported",
          `${member.name} is xz-compressed; the xz decoder is unavailable on this platform.`,
        );
      throw new DebPackageFormatFailure(
        decoded.error.kind,
        decoded.error.kind === "truncated"
          ? `${member.name} is a truncated xz stream.`
          : `${member.name} is not a readable xz stream.`,
        undefined,
        decoded.error.kind === "malformed"
          ? { cause: decoded.error.cause }
          : undefined,
      );
    }
    return decoded.value;
  }
  if (compression === "gzip" || compression === "zstd") {
    const format = compression === "gzip" ? "gzip" : "Zstandard";
    try {
      return compression === "gzip"
        ? gunzipSync(member.bytes, { maxOutputLength: limit })
        : zstdDecompressSync(member.bytes, {
            maxOutputLength: Math.max(1, limit),
            params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
          });
    } catch (cause: unknown) {
      const code = reportedSystemCode(cause);
      if (code === "ERR_BUFFER_TOO_LARGE") throw oversize(true);
      if (code === "ZSTD_error_frameParameter_windowTooLarge")
        throw new DebPackageAllowanceFailure(
          "zstd_window_bytes",
          ZSTD_WINDOW_MAX_BYTES,
          `${member.name} requires a Zstandard decoder window above the fixed ${String(ZSTD_WINDOW_MAX_BYTES / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
          undefined,
          { cause },
        );
      const truncated = code === "Z_BUF_ERROR";
      throw new DebPackageFormatFailure(
        truncated ? "truncated" : "malformed",
        truncated
          ? `${member.name} is a truncated ${format} stream.`
          : `${member.name} is not a readable ${format} stream.`,
        undefined,
        { cause },
      );
    }
  }
  if (member.bytes.length > limit) throw oversize(false);
  return member.bytes;
};

const countNonEmptyLines = (text: string): number => {
  let count = 0;
  let lineHasNonWhitespace = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      if (lineHasNonWhitespace) count += 1;
      lineHasNonWhitespace = false;
      continue;
    }
    if (lineHasNonWhitespace) continue;
    if (code <= 0x20) {
      if (
        code !== 0x20 &&
        code !== 0x09 &&
        code !== 0x0d &&
        code !== 0x0b &&
        code !== 0x0c
      )
        lineHasNonWhitespace = true;
      continue;
    }
    if (code < 0x80) {
      lineHasNonWhitespace = true;
      continue;
    }
    if (text[i]!.trim().length > 0) lineHasNonWhitespace = true;
  }
  if (lineHasNonWhitespace) count += 1;
  return count;
};

const listedFile = (
  files: ReadonlyMap<string, Uint8Array>,
  name: string,
): { present: boolean; count: number | null; text: string | null } => {
  const bytes = files.get(name);
  if (bytes === undefined) return { present: false, count: null, text: null };
  const text = decodeUtf8PreservingBomOrNull(bytes);
  if (text === null) return { present: true, count: null, text: null };
  return { present: true, count: countNonEmptyLines(text), text };
};

const interpreterLine = (bytes: Uint8Array): string | null => {
  if (bytes.length < 2 || bytes[0] !== 0x23 || bytes[1] !== 0x21) return null;
  const newline = bytes.indexOf(0x0a);
  const line = decodeUtf8PreservingBomOrNull(
    bytes.subarray(2, newline === -1 ? bytes.length : newline),
  );
  if (line === null) return null;
  const interpreter = line.replace(/\r$/u, "").trim();
  return interpreter.length === 0 ? null : interpreter;
};

const countDeclaredConffiles = (text: string, missing: Set<string>): number => {
  let count = 0;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    const line = text
      .slice(start, end === -1 ? text.length : end)
      .trim()
      .replace(/^remove-on-upgrade\s+/u, "");
    if (line.startsWith("/") && missing.delete(logicalTarPath(line.slice(1))))
      count += 1;
    if (end === -1) break;
    start = end + 1;
  }
  return count;
};

interface ParsedControl {
  readonly control: DebControl;
  readonly controlFilePresent: boolean;
  readonly md5sumsText: string | null;
  readonly conffilesText: string | null;
}

const parseControl = (
  files: ReadonlyMap<string, Uint8Array>,
  issues: DebPackageIssue[],
  limitations: string[],
): ParsedControl => {
  const bytes = files.get("control");
  const text =
    bytes === undefined ? null : decodeUtf8PreservingBomOrNull(bytes);
  const fields = text === null ? undefined : deb822Paragraphs(text, 1)[0];
  const textField = (name: string): string | null =>
    nonempty(fields?.get(name));
  const addControlIssue = (field: string, detail: string): void => {
    issues.push({
      kind: "malformed",
      member: "control.tar",
      field,
      detail,
      offset: null,
    });
  };
  const versionText = textField("version");
  let version: DebControl["version"] = null;
  if (versionText !== null) {
    const parsed = parseDebianVersion(versionText);
    version = parsed.version;
    if (parsed.issue !== null) addControlIssue("Version", parsed.issue);
  }
  const installedText = textField("installed-size");
  let installed_size: number | null = null;
  if (installedText !== null) {
    const parsed = parseDecimal(installedText);
    if (parsed === null)
      addControlIssue(
        "Installed-Size",
        "Installed-Size is not a non-negative integer.",
      );
    else installed_size = parsed;
  }
  const essentialText = textField("essential");
  let essential: boolean | null = null;
  if (essentialText !== null) {
    const lowered = essentialText.toLowerCase();
    if (lowered === "yes") essential = true;
    else if (lowered === "no") essential = false;
    else addControlIssue("Essential", "Essential is not yes or no.");
  }
  const description = textField("description");
  const descriptionNewline =
    description === null ? -1 : description.indexOf("\n");
  const description_summary =
    description === null
      ? null
      : (descriptionNewline === -1
          ? description
          : description.slice(0, descriptionNewline)
        ).trim();
  let alternatives = 0;
  for (const field of DEB_RELATIONSHIP_FIELDS) {
    const raw = fields?.get(
      DEB_CONTROL_RELATIONSHIP_NAMES[field].toLowerCase(),
    );
    if (raw === undefined) continue;
    alternatives += countDebianRelationshipItems(
      raw,
      MAX_DEB_RELATIONSHIP_ALTERNATIVES - alternatives,
    );
    if (alternatives > MAX_DEB_RELATIONSHIP_ALTERNATIVES)
      throw new DebPackageAllowanceFailure(
        "relationship_alternatives",
        MAX_DEB_RELATIONSHIP_ALTERNATIVES,
        `control relationship fields declare more than ${String(MAX_DEB_RELATIONSHIP_ALTERNATIVES)} alternatives or restriction items.`,
      );
  }
  const relationships = Object.fromEntries(
    DEB_RELATIONSHIP_FIELDS.map((field) => {
      const raw = fields?.get(
        DEB_CONTROL_RELATIONSHIP_NAMES[field].toLowerCase(),
      );
      if (raw === undefined) return [field, null];
      const parsed = parseDebianRelationshipField(raw);
      if (parsed.firstUnread !== null) {
        const name = DEB_CONTROL_RELATIONSHIP_NAMES[field];
        const first = ellipsisExcerpt(parsed.firstUnread, 120);
        addControlIssue(
          name,
          unreadableRelationshipsDetail(name, parsed.unreadCount, first),
        );
      }
      return [field, parsed.groups];
    }),
  ) as DebControl["relationships"];
  const conffiles = listedFile(files, "conffiles");
  const md5sums = listedFile(files, "md5sums");
  const scripts = DEB_MAINTAINER_SCRIPTS.flatMap((name) => {
    const bytes = files.get(name);
    return bytes === undefined
      ? []
      : [{ name, interpreter: interpreterLine(bytes), bytes: bytes.length }];
  });
  if (bytes !== undefined && text === null)
    addControlIssue("control", "control is not valid UTF-8.");
  if (conffiles.present && conffiles.text === null)
    addControlIssue("conffiles", "conffiles is not valid UTF-8.");
  if (md5sums.present && md5sums.text === null)
    addControlIssue("md5sums", "md5sums is not valid UTF-8.");
  const redactedHomepage = redactRecordedTransportUrl(textField("homepage"));
  if (redactedHomepage.url_credentials_redacted)
    limitations.push(
      "Transport credentials were redacted from the Homepage URL.",
    );
  return {
    control: {
      package: textField("package"),
      version,
      architecture: textField("architecture"),
      maintainer: textField("maintainer"),
      installed_size,
      section: textField("section"),
      priority: textField("priority"),
      homepage: redactedHomepage.url,
      description_summary:
        description_summary === "" ? null : description_summary,
      source: textField("source"),
      multi_arch: textField("multi-arch"),
      essential,
      relationships,
      conffiles: { present: conffiles.present, count: conffiles.count },
      md5sums: { present: md5sums.present, count: md5sums.count },
      maintainer_scripts: scripts,
    },
    controlFilePresent: bytes !== undefined,
    md5sumsText: md5sums.text,
    conffilesText: conffiles.present ? conffiles.text : "",
  };
};

const MD5SUM_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  n: "\n",
  r: "\r",
};

const unescapeMd5Name = (name: string): string | undefined => {
  let unknown = false;
  const text = name.replaceAll(/\\(.?)/gu, (_, next: string) => {
    const value = Object.hasOwn(MD5SUM_ESCAPES, next)
      ? MD5SUM_ESCAPES[next]
      : undefined;
    if (value === undefined) unknown = true;
    return value ?? "";
  });
  return unknown ? undefined : text;
};

const md5Paths = (
  text: string,
): { readonly paths: readonly string[]; readonly unread: number } => {
  const paths: string[] = [];
  let unread = 0;
  let start = 0;
  while (start <= text.length) {
    const end = text.indexOf("\n", start);
    const lineEnd = end === -1 ? text.length : end;
    const trimmedEnd =
      lineEnd > start && text.charCodeAt(lineEnd - 1) === 0x0d
        ? lineEnd - 1
        : lineEnd;
    if (trimmedEnd > start) {
      const line = text.slice(start, trimmedEnd);
      const escaped = line.startsWith("\\");
      const match = /^[0-9a-f]{32} [ *](.*)$/isu.exec(
        escaped ? line.slice(1) : line,
      );
      const name =
        match?.[1] === undefined
          ? undefined
          : escaped
            ? unescapeMd5Name(match[1])
            : match[1];
      if (name === undefined) unread += 1;
      else paths.push(logicalTarPath(name));
    }
    if (end === -1) break;
    start = end + 1;
  }
  return { paths, unread };
};

const attachPartial = (cause: unknown, partial: DebPackage): never => {
  if (
    cause instanceof AnalysisCancelledError &&
    cause.diagnostics?.partial === undefined
  )
    throw cancelledBy(OPERATION, cause, {
      diagnostics: {
        ...cause.diagnostics,
        partial: partial satisfies JsonValue,
      },
    });
  if (cause instanceof DebPackageFormatFailure && cause.partial === undefined)
    throw new DebPackageFormatFailure(cause.kind, cause.message, partial, {
      cause,
    });
  if (cause instanceof DebPackageCapacityFailure && cause.partial === undefined)
    throw new DebPackageCapacityFailure(
      cause.resource,
      cause.maximum,
      cause.message,
      partial,
    );
  if (
    cause instanceof DebPackageAllowanceFailure &&
    cause.partial === undefined
  )
    throw new DebPackageAllowanceFailure(
      cause.allowance,
      cause.maximum,
      cause.message,
      partial,
    );
  throw cause;
};

export const parseDebPackage = async (
  bytes: Uint8Array,
  artifact: DebPackage["artifact"],
  input: InspectDebPackageInput,
  signal?: AbortSignal,
): Promise<DebPackage> => {
  throwIfCancelled(OPERATION, signal);
  const parsedAr = await parseArMembers(bytes, input.max_ar_members);
  const arMembers = parsedAr.members;
  const members: DebArMember[] = arMembers.map(
    ({ bytes: payload, ...member }) => ({
      ...member,
      compression: detectCompression(member.name, payload),
    }),
  );
  const firstMembers = new Map<ParsedArMember["role"], ParsedArMember>();
  const extra_member_names: string[] = [];
  const limitations: string[] = [...BASE_LIMITATIONS];
  for (const member of arMembers) {
    if (member.role === "unknown") extra_member_names.push(member.name);
    else if (firstMembers.has(member.role)) {
      extra_member_names.push(member.name);
      limitations.push(
        `ar member ${member.name} repeats an earlier member's role and was not read.`,
      );
    } else firstMembers.set(member.role, member);
  }
  const debianBinary = firstMembers.get("debian-binary");
  const format_version =
    debianBinary === undefined
      ? null
      : nonempty(
          decodeUtf8PreservingBomOrNull(debianBinary.bytes)?.replace(
            /\n$/u,
            "",
          ) ?? "",
        );
  const issues: DebPackageIssue[] = [];
  let control: DebControl | null = null;
  let controlFilePresent = false;
  let md5sumsText: string | null = null;
  let conffilesText: string | null = null;
  let controlTar: TarParse | null = null;
  let dataTar: TarParse | null = null;
  let examined_control_bytes = 0;
  let examined_data_bytes = 0;
  const controlMember = firstMembers.get("control");
  const dataMember = firstMembers.get("data");
  const report = (
    finalStatus?: DebPackage["coverage"]["status"],
    md5sumsCrossCheck: DebPackage["md5sums_cross_check"] = null,
  ): DebPackage => {
    const dataEntries = dataTar?.entries ?? [];
    const controlEntries = controlTar?.entries.length ?? 0;
    const snapshot = <Row>(rows: Row[]): Row[] =>
      finalStatus === undefined ? [...rows] : rows;
    return {
      artifact,
      ar: {
        magic: "!<arch>\n",
        format_version,
        members: snapshot(members),
        extra_member_names: snapshot(extra_member_names),
      },
      control,
      data_entries: snapshot(dataEntries),
      md5sums_cross_check: md5sumsCrossCheck,
      issues: snapshot(issues),
      coverage: {
        status: finalStatus ?? "partial",
        ar_members: members.length,
        control_entries: controlEntries,
        data_entries: dataEntries.length,
        examined_control_bytes,
        examined_data_bytes,
      },
      limitations: snapshot(limitations),
    };
  };
  if (parsedAr.error !== undefined) attachPartial(parsedAr.error, report());
  const noteTrailingBytes = (tar: TarParse, memberName: string): void => {
    if (tar.trailingNonZeroBytes > 0)
      limitations.push(
        `${String(tar.trailingNonZeroBytes)} non-zero byte(s) follow the tar end-of-archive marker in ${memberName}; they were not inventoried.`,
      );
  };
  try {
    if (controlMember !== undefined) {
      const expanded = await expandArchive(
        controlMember,
        input.max_control_bytes,
        signal,
      );
      examined_control_bytes = expanded.length;
      const controlFiles = new Map<string, Uint8Array>();
      controlTar = parseTar(
        expanded,
        input.max_control_entries,
        controlMember.name,
        { resource: "max_control_bytes", maximum: input.max_control_bytes },
        controlFiles,
      );
      noteTrailingBytes(controlTar, controlMember.name);
      if (controlTar.entries.length > 0) {
        const parsedControl = parseControl(controlFiles, issues, limitations);
        control = parsedControl.control;
        controlFilePresent = parsedControl.controlFilePresent;
        md5sumsText = parsedControl.md5sumsText;
        conffilesText = parsedControl.conffilesText;
      }
      if (controlTar.error !== undefined)
        attachPartial(controlTar.error, report());
    }
    if (dataMember !== undefined) {
      const expanded = await expandArchive(
        dataMember,
        input.max_data_bytes,
        signal,
      );
      examined_data_bytes = expanded.length;
      dataTar = parseTar(expanded, input.max_data_entries, dataMember.name, {
        resource: "max_data_bytes",
        maximum: input.max_data_bytes,
      });
      noteTrailingBytes(dataTar, dataMember.name);
      if (dataTar.error !== undefined) attachPartial(dataTar.error, report());
    }
  } catch (cause: unknown) {
    attachPartial(cause, report());
  }
  let md5sums_cross_check: DebPackage["md5sums_cross_check"] = null;
  if (control !== null && control.md5sums.present && md5sumsText === null)
    limitations.push(
      "md5sums is not readable UTF-8 text; the md5sums cross-check is unknown.",
    );
  else if (md5sumsText !== null && dataTar === null)
    limitations.push(
      "No data.tar inventory was read; the md5sums cross-check is unknown.",
    );
  if (md5sumsText !== null && dataTar !== null) {
    const { paths: listed, unread } = md5Paths(md5sumsText);
    if (unread > 0)
      limitations.push(
        `${String(unread)} md5sums line(s) are not md5sum digest lines and were not compared.`,
      );
    const inventory = new Set<string>();
    for (const entry of dataTar.entries) {
      if (entry.type === "file" || entry.type === "hardlink")
        inventory.add(logicalTarPath(entry.path));
    }
    let present = 0;
    let missing_from_inventory = 0;
    for (const path of listed) {
      if (inventory.has(path)) present += 1;
      else missing_from_inventory += 1;
    }
    const listedSet = new Set(listed);
    const unlisted = new Set(
      [...inventory].filter((path) => !listedSet.has(path)),
    );
    const missing_from_md5sums = unlisted.size;
    md5sums_cross_check = {
      listed: listed.length,
      present,
      missing_from_inventory,
      missing_from_md5sums,
      ...(conffilesText === null
        ? {}
        : {
            conffiles_missing_from_md5sums: countDeclaredConffiles(
              conffilesText,
              unlisted,
            ),
          }),
    };
  }
  for (const tar of [controlTar, dataTar])
    if (tar !== null && tar.undecodableNames > 0)
      limitations.push(undecodableTarNamesLimitation(tar.undecodableNames));
  for (const [tar, member] of [
    [controlTar, controlMember],
    [dataTar, dataMember],
  ] as const) {
    if (tar === null || member === undefined) continue;
    let unreadable = 0;
    for (const entry of tar.entries) if (entry.mode === null) unreadable += 1;
    if (unreadable > 0)
      issues.push({
        kind: "malformed",
        member: member.name,
        field: "mode",
        detail: `${String(unreadable)} tar entries in ${member.name} have a mode field that is not octal; their mode is reported as null.`,
        offset: null,
      });
  }
  if (controlMember === undefined)
    limitations.push("No control.tar member was present.");
  if (dataMember === undefined)
    limitations.push("No data.tar member was present.");
  if (controlTar !== null && !controlFilePresent)
    limitations.push("control.tar held no control file.");
  if (debianBinary === undefined)
    limitations.push("No debian-binary member was present.");
  if (format_version === null)
    limitations.push("debian-binary format version is unknown.");
  const status =
    issues.length === 0 &&
    extra_member_names.length === 0 &&
    format_version !== null &&
    controlFilePresent &&
    dataMember !== undefined &&
    (controlTar?.trailingNonZeroBytes ?? 0) === 0 &&
    (dataTar?.trailingNonZeroBytes ?? 0) === 0
      ? "complete"
      : "partial";
  return report(status, md5sums_cross_check);
};
