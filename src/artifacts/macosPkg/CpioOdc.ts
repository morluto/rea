import { gunzipSync } from "node:zlib";

import { BinaryReader } from "../../domain/binaryContainer.js";
import { withoutCurrentDirectoryPrefix } from "../../resources/index.js";

import {
  MACOS_PKG_FORMAT,
  MACOS_PKG_MAX_CPIO_ARCHIVE_BYTES,
  MACOS_PKG_MAX_CPIO_MEMBERS,
  MACOS_PKG_MAX_CPIO_NAME_BYTES,
  MACOS_PKG_MAX_SYMLINK_TARGET_BYTES,
  macosPkgLimitFailure,
  type MacosPkgParseError,
} from "../../domain/macosPkgFormat.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import { err, ok, type Result } from "../../domain/result.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { observedSymlinkTarget } from "../../domain/symlinkTarget.js";
import { isZlibOutputLimitError } from "./XarInflate.js";

export const CPIO_ODC_MAGIC = "070707";
export const CPIO_ODC_HEADER_BYTES = 76;
export const PBZX_MAGIC = Buffer.from("pbzx");
export const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const TRAILER = "TRAILER!!!";

export type CpioMemberKind = "file" | "directory" | "symlink" | "other";

export interface CpioMember {
  readonly name: string;
  readonly kind: CpioMemberKind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly symlinkTarget: string | null;
  readonly contents: Buffer | null;
}

export type PayloadCompression =
  | "gzip-cpio-odc"
  | "cpio-odc"
  | "pbzx"
  | "unsupported";

export const detectPayloadCompression = (bytes: Buffer): PayloadCompression => {
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(PBZX_MAGIC))
    return "pbzx";
  if (bytes.length >= 2 && bytes.subarray(0, 2).equals(GZIP_MAGIC))
    return "gzip-cpio-odc";
  if (
    bytes.length >= CPIO_ODC_MAGIC.length &&
    bytes.subarray(0, CPIO_ODC_MAGIC.length).toString("ascii") ===
      CPIO_ODC_MAGIC
  )
    return "cpio-odc";
  return "unsupported";
};

const octalField = (
  header: Buffer,
  start: number,
  width: number,
  field: string,
): Result<number, MacosPkgParseError> => {
  const text = header.subarray(start, start + width).toString("ascii");
  if (!/^[0-7]+$/u.test(text))
    return err(
      malformedInput(MACOS_PKG_FORMAT, `cpio odc ${field} is not octal`, {
        field,
      }),
    );
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value))
    return err(
      malformedInput(
        MACOS_PKG_FORMAT,
        `cpio odc ${field} is not an exact nonnegative extent`,
        { field },
      ),
    );
  return ok(value);
};

const memberKind = (mode: number): CpioMemberKind => {
  const type = mode & S_IFMT;
  if (type === S_IFDIR) return "directory";
  if (type === S_IFREG) return "file";
  if (type === S_IFLNK) return "symlink";
  return "other";
};

const basenameOf = (name: string): string => {
  const parts = name.split("/").filter((part) => part !== "" && part !== ".");
  return parts.at(-1) ?? name;
};

export const isInstallScriptName = (name: string): boolean => {
  const base = basenameOf(name);
  return base === "preinstall" || base === "postinstall";
};

interface LinkRecord {
  readonly index: number;
  readonly linkCount: number;
}

const normalizedMemberName = (member: CpioMember): string =>
  withoutCurrentDirectoryPrefix(member.name);

/** The data path an AppleDouble `._` record belongs to, or null. */
const appleDoubleBase = (member: CpioMember): string | null => {
  const name = normalizedMemberName(member);
  const base = name.lastIndexOf("/") + 1;
  return name.startsWith("._", base)
    ? name.slice(0, base) + name.slice(base + 2)
    : null;
};

/** pkgbuild can give an AppleDouble header file the same inode as its data file. */
const hasAppleDoubleHeader = (contents: Buffer | null): boolean => {
  if (contents === null || contents.length < 26) return false;
  const reader = new BinaryReader(contents, false, MACOS_PKG_FORMAT);
  if (reader.u32(0) !== 0x00051607 || reader.u32(4) !== 0x00020000)
    return false;

  // RFC 1740 Appendix B: descriptors are 12 bytes and omit the data fork.
  const tableEnd = 26 + 12 * reader.u16(24);
  if (tableEnd > contents.length) return false;
  for (let entry = 26; entry < tableEnd; entry += 12) {
    const id = reader.u32(entry);
    const start = reader.u32(entry + 4);
    const length = reader.u32(entry + 8);
    if (id <= 1 || start < tableEnd || start + length > contents.length)
      return false;
  }
  return true;
};

interface LinkGroup {
  readonly data: readonly LinkRecord[];
  /** Empty sidecars classified only by a later AppleDouble header. */
  readonly penalty: number;
}

/**
 * Classify one candidate group of same-inode records. AppleDouble records
 * keep their own bytes and never donate or receive a data body. An empty
 * `._` record counts as a sidecar only inside a group carrying validated
 * AppleDouble metadata for a sibling in that same group; otherwise it is a
 * data path in its own right. Returns null when the records do not form a
 * complete, unambiguous group.
 */
const classifyLinkGroup = (
  members: readonly CpioMember[],
  records: readonly LinkRecord[],
): LinkGroup | null => {
  const linkCount = records[0]?.linkCount;
  if (linkCount === undefined || linkCount < 2) return null;
  if (records.some((record) => record.linkCount !== linkCount)) return null;
  const definiteSidecars = new Set(
    records.filter((record) => {
      const member = members[record.index]!;
      return (
        appleDoubleBase(member) !== null &&
        hasAppleDoubleHeader(member.contents)
      );
    }),
  );
  const firstDefinite = records.findIndex((record) =>
    definiteSidecars.has(record),
  );
  const data: LinkRecord[] = [];
  let penalty = 0;
  for (const [position, record] of records.entries()) {
    if (definiteSidecars.has(record)) continue;
    const member = members[record.index]!;
    const base = appleDoubleBase(member);
    if (firstDefinite !== -1 && base !== null && member.size === 0) {
      const sibling = records.some(
        (other) =>
          !definiteSidecars.has(other) &&
          normalizedMemberName(members[other.index]!) === base,
      );
      // A sidecar whose data sibling is outside the group may belong to a
      // record the archive has not shown; preserve that uncertainty.
      if (!sibling) return null;
      if (position < firstDefinite) penalty += 1;
      continue;
    }
    data.push(record);
  }
  for (const record of definiteSidecars) {
    const base = appleDoubleBase(members[record.index]!);
    if (
      !data.some(
        (other) => normalizedMemberName(members[other.index]!) === base,
      )
    )
      return null;
  }
  return data.length === linkCount ? { data, penalty } : null;
};

const resolveLinkGroup = (members: CpioMember[], group: LinkGroup): number => {
  const bodies = group.data.map((record) => members[record.index]!.contents!);
  const contents = bodies.find((body) => body.length > 0);
  if (
    contents === undefined ||
    bodies.some((body) => body.length > 0 && !body.equals(contents))
  )
    return 0;
  let aliasBytes = 0;
  for (const record of group.data) {
    const member = members[record.index]!;
    if (member.size > 0) continue;
    members[record.index] = { ...member, size: contents.length, contents };
    aliasBytes += contents.length;
  }
  return aliasBytes;
};

/**
 * Resolve single-body hard-link aliases for one device/inode sequence.
 * Writers can reuse the inode after a complete group, so the sequence is
 * partitioned into complete groups. A partition that needs a later
 * AppleDouble header to reclassify an earlier ordinary `._` file loses to
 * one that completes that file's own group first.
 */
const resolveHardLinks = (
  members: CpioMember[],
  records: readonly LinkRecord[],
): number => {
  const candidates = new Map<number, Map<number, LinkGroup>>();
  for (let start = 0; start < records.length; start += 1) {
    const linkCount = records[start]!.linkCount;
    let definiteData = 0;
    for (let end = start + 1; end <= records.length; end += 1) {
      const record = records[end - 1]!;
      if (record.linkCount !== linkCount) break;
      const member = members[record.index]!;
      const definiteSidecar =
        appleDoubleBase(member) !== null &&
        hasAppleDoubleHeader(member.contents);
      const tentativeSidecar =
        appleDoubleBase(member) !== null && member.size === 0;
      if (!definiteSidecar && !tentativeSidecar) definiteData += 1;
      if (definiteData > linkCount) break;
      if (end - start > 4 * linkCount + 8) break;
      const group = classifyLinkGroup(members, records.slice(start, end));
      if (group !== null) {
        const byEnd = candidates.get(start) ?? new Map<number, LinkGroup>();
        byEnd.set(end, group);
        candidates.set(start, byEnd);
      }
    }
  }
  const best = new Map<number, { penalty: number; next: number }>();
  best.set(records.length, { penalty: 0, next: records.length });
  for (let start = records.length - 1; start >= 0; start -= 1) {
    for (const [end, group] of candidates.get(start) ?? []) {
      const rest = best.get(end);
      if (rest === undefined) continue;
      const penalty = group.penalty + rest.penalty;
      const current = best.get(start);
      if (
        current === undefined ||
        penalty < current.penalty ||
        (penalty === current.penalty && end < current.next)
      )
        best.set(start, { penalty, next: end });
    }
  }
  let aliasBytes = 0;
  let start = 0;
  while (start < records.length) {
    const chosen = best.get(start);
    if (chosen !== undefined && chosen.next > start) {
      aliasBytes += resolveLinkGroup(
        members,
        candidates.get(start)!.get(chosen.next)!,
      );
      start = chosen.next;
      continue;
    }
    // No partition covers the rest: resolve a complete leading group if
    // one exists, then leave the remainder exactly as recorded.
    const leading = [...(candidates.get(start) ?? [])].sort(
      (a, b) => a[1].penalty - b[1].penalty || a[0] - b[0],
    )[0];
    if (leading === undefined) break;
    aliasBytes += resolveLinkGroup(members, leading[1]);
    start = leading[0];
  }
  return aliasBytes;
};

const parseCpioOdcInto = (
  bytes: Buffer,
  members: CpioMember[],
  hardLinks: Map<string, LinkRecord[]>,
  remainingMembers: number = MACOS_PKG_MAX_CPIO_MEMBERS,
  packageMaxMembers: number = Math.max(
    MACOS_PKG_MAX_CPIO_MEMBERS,
    Math.floor(remainingMembers),
  ),
): Result<readonly CpioMember[], MacosPkgParseError> => {
  const effectiveMax = Math.max(0, Math.floor(packageMaxMembers));
  const memberLimit = Math.max(
    0,
    Math.min(Math.floor(remainingMembers), effectiveMax),
  );
  let cursor = 0;
  for (;;) {
    if (cursor + CPIO_ODC_HEADER_BYTES > bytes.length)
      return err(
        truncatedInput(MACOS_PKG_FORMAT, "cpio odc header is truncated", {
          field: "cpio",
          offset: cursor,
        }),
      );
    const header = bytes.subarray(cursor, cursor + CPIO_ODC_HEADER_BYTES);
    const magic = header.subarray(0, 6).toString("ascii");
    if (magic !== CPIO_ODC_MAGIC)
      return err(
        malformedInput(
          MACOS_PKG_FORMAT,
          `cpio odc magic mismatch at offset ${String(cursor)}`,
          { field: "cpio", offset: cursor },
        ),
      );
    const mode = octalField(header, 18, 6, "mode");
    if (!mode.ok) return mode;
    const uid = octalField(header, 24, 6, "uid");
    if (!uid.ok) return uid;
    const gid = octalField(header, 30, 6, "gid");
    if (!gid.ok) return gid;
    const namesize = octalField(header, 59, 6, "namesize");
    if (!namesize.ok) return namesize;
    const filesize = octalField(header, 65, 11, "filesize");
    if (!filesize.ok) return filesize;
    if (namesize.value < 1 || namesize.value > MACOS_PKG_MAX_CPIO_NAME_BYTES)
      return err(
        macosPkgLimitFailure(
          `cpio odc namesize ${String(namesize.value)} is outside the ${String(MACOS_PKG_MAX_CPIO_NAME_BYTES)}-byte allowance`,
          {
            name: "macos_pkg_cpio_name_bytes",
            maximum: MACOS_PKG_MAX_CPIO_NAME_BYTES,
            required: namesize.value,
          },
          "namesize",
        ),
      );
    cursor += CPIO_ODC_HEADER_BYTES;
    const nameOffset = cursor;
    if (cursor + namesize.value > bytes.length)
      return err(
        truncatedInput(MACOS_PKG_FORMAT, "cpio odc name is truncated", {
          field: "name",
          offset: cursor,
        }),
      );
    const nameBytes = bytes.subarray(cursor, cursor + namesize.value);
    cursor += namesize.value;
    const nul = nameBytes.indexOf(0);
    const rawNameBytes = nameBytes.subarray(
      0,
      nul === -1 ? nameBytes.length : nul,
    );
    let name: string;
    try {
      name = decodeStrictUtf8(rawNameBytes, "preserve");
    } catch (cause: unknown) {
      return err(
        malformedInput(
          MACOS_PKG_FORMAT,
          `cpio odc member name at offset ${String(nameOffset)} is not valid UTF-8`,
          { field: "name", offset: nameOffset, cause },
        ),
      );
    }
    if (name === TRAILER) {
      if (nul !== nameBytes.length - 1)
        return err(
          malformedInput(
            MACOS_PKG_FORMAT,
            "cpio odc trailer name is not exactly NUL-terminated",
            { field: "name", offset: nameOffset },
          ),
        );
      if (filesize.value !== 0)
        return err(
          malformedInput(
            MACOS_PKG_FORMAT,
            "cpio odc trailer declares a non-zero size",
            {
              field: "cpio",
              offset: cursor,
            },
          ),
        );
      // Writers may pad the last output block with zeros. Other bytes are
      // outside the archive we inventoried, even if they form another cpio.
      let offset = cursor;
      while (offset < bytes.length && bytes[offset] === 0) offset++;
      if (offset < bytes.length)
        return err(
          malformedInput(
            MACOS_PKG_FORMAT,
            `cpio odc has non-zero data at offset ${String(offset)} after its trailer; remaining bytes were not inventoried`,
            { field: "cpio", offset },
          ),
        );
      return ok(members);
    }
    if (cursor + filesize.value > bytes.length)
      return err(
        truncatedInput(
          MACOS_PKG_FORMAT,
          `cpio odc member ${name} is truncated`,
          { field: "filesize", offset: cursor },
        ),
      );
    if (members.length >= memberLimit)
      return err(
        macosPkgLimitFailure(
          memberLimit < effectiveMax
            ? `cpio odc archives exceed the ${String(effectiveMax)}-member package allowance; raise artifact_limits.expanded_bytes to admit more cpio members`
            : `cpio odc archive declares more than ${String(effectiveMax)} members; raise artifact_limits.expanded_bytes to admit more cpio members`,
          {
            name: "macos_pkg_cpio_members",
            maximum: effectiveMax,
            required: effectiveMax - memberLimit + members.length + 1,
          },
          "cpio",
        ),
      );
    const kind = memberKind(mode.value);
    const body = bytes.subarray(cursor, cursor + filesize.value);
    cursor += filesize.value;
    let symlinkTarget: string | null = null;
    let contents: Buffer | null = null;
    if (kind === "symlink") {
      if (body.length > MACOS_PKG_MAX_SYMLINK_TARGET_BYTES)
        return err(
          macosPkgLimitFailure(
            `cpio odc symlink target for ${name} exceeds ${String(MACOS_PKG_MAX_SYMLINK_TARGET_BYTES)} bytes`,
            {
              name: "macos_pkg_symlink_target_bytes",
              maximum: MACOS_PKG_MAX_SYMLINK_TARGET_BYTES,
              required: body.length,
            },
            "link",
          ),
        );
      contents = Buffer.from(body);
      symlinkTarget = observedSymlinkTarget(contents).text;
    } else if (kind === "file") contents = Buffer.from(body);
    if (kind === "file" && contents !== null) {
      const links = octalField(header, 36, 6, "nlink");
      const device = octalField(header, 6, 6, "dev");
      const inode = octalField(header, 12, 6, "ino");
      if (links.ok && device.ok && inode.ok && links.value > 1) {
        const key = `${String(device.value)}:${String(inode.value)}`;
        const records = hardLinks.get(key) ?? [];
        records.push({ index: members.length, linkCount: links.value });
        hardLinks.set(key, records);
      }
    }
    members.push({
      name,
      kind,
      mode: mode.value,
      uid: uid.value,
      gid: gid.value,
      size: filesize.value,
      symlinkTarget,
      contents,
    });
  }
};

export interface CpioOdcPrefix {
  /** Members read completely before the archive ended or failed. */
  readonly members: readonly CpioMember[];
  /** Logical bytes exposed through resolved hard-link aliases. */
  readonly aliasBytes: number;
  /** The parse failure, or null when the trailer and padding were valid. */
  readonly failure: MacosPkgParseError | null;
}

/**
 * Parse an uncompressed odc (`070707`) cpio archive, keeping every member read
 * before a damaged or missing tail alongside the reason parsing stopped.
 */
export const parseCpioOdcPrefix = (
  bytes: Buffer,
  remainingMembers: number = MACOS_PKG_MAX_CPIO_MEMBERS,
  packageMaxMembers: number = Math.max(
    MACOS_PKG_MAX_CPIO_MEMBERS,
    Math.floor(remainingMembers),
  ),
): CpioOdcPrefix => {
  const members: CpioMember[] = [];
  const hardLinks = new Map<string, LinkRecord[]>();
  const parsed = parseCpioOdcInto(
    bytes,
    members,
    hardLinks,
    remainingMembers,
    packageMaxMembers,
  );
  // Some writers store a hard-linked body only once. Resolve aliases
  // within this archive, sharing the retained byte buffer.
  let aliasBytes = 0;
  for (const records of hardLinks.values())
    aliasBytes += resolveHardLinks(members, records);
  return { members, aliasBytes, failure: parsed.ok ? null : parsed.error };
};

/**
 * Parse an uncompressed odc (`070707`) cpio archive. Member bytes are retained
 * only for files and symlink targets so the reader can hash/extract them.
 */
export const parseCpioOdc = (
  bytes: Buffer,
): Result<readonly CpioMember[], MacosPkgParseError> => {
  const parsed = parseCpioOdcPrefix(bytes);
  return parsed.failure === null ? ok(parsed.members) : err(parsed.failure);
};

const cpioArchiveLimit = (maximum: number): MacosPkgParseError =>
  macosPkgLimitFailure(
    `cpio archive exceeds the ${String(maximum)}-byte decode allowance; raise artifact_limits.expanded_bytes to admit larger Scripts/Payload archives`,
    { name: "macos_pkg_cpio_archive_bytes", maximum },
    "cpio",
  );

/**
 * Inflates a gzip member without producing more than `maximum` bytes. Callers
 * that share an aggregate expansion budget pass what remains of it, so the
 * decoded size is accounted for before the output is allocated.
 */
const gunzipBounded = (
  bytes: Buffer,
  maximum: number = MACOS_PKG_MAX_CPIO_ARCHIVE_BYTES,
): Result<Buffer, MacosPkgParseError> => {
  const limit = Math.max(0, Math.floor(maximum));
  try {
    return ok(gunzipSync(bytes, { maxOutputLength: limit }));
  } catch (cause: unknown) {
    if (isZlibOutputLimitError(cause))
      return err(
        macosPkgLimitFailure(
          `gzip payload exceeds the ${String(limit)}-byte decode allowance; raise artifact_limits.expanded_bytes to admit larger Scripts/Payload archives`,
          {
            name: "macos_pkg_cpio_archive_bytes",
            maximum: limit,
          },
          "gzip",
        ),
      );
    return err(
      malformedInput(MACOS_PKG_FORMAT, `gzip payload is not valid gzip data`, {
        field: "gzip",
        cause,
      }),
    );
  }
};

export interface ArchiveInventory {
  readonly compression: PayloadCompression;
  readonly members: readonly CpioMember[];
  readonly decodedBytes: number;
  readonly aliasBytes: number;
  /** Set when members were read but the archive tail was damaged. */
  readonly partialFailure: MacosPkgParseError | null;
}

const inventoryParsedArchive = (
  compression: PayloadCompression,
  parsed: CpioOdcPrefix,
  decodedBytes: number,
): Result<ArchiveInventory, MacosPkgParseError> => {
  // A failure before any complete member has nothing to keep; otherwise the
  // members read safely stay in the inventory next to the refusal.
  if (parsed.failure !== null && parsed.members.length === 0)
    return err(parsed.failure);
  return ok({
    compression,
    members: parsed.members,
    decodedBytes,
    aliasBytes: parsed.aliasBytes,
    partialFailure: parsed.failure,
  });
};

/**
 * Inventories a Scripts or Payload archive. `maximum` caps the decoded cpio
 * bytes; `decodedBytes` reports what the decode produced so a caller can
 * charge it against a shared budget.
 */
export const inventoryCompressedArchive = (
  bytes: Buffer,
  maximum: number = MACOS_PKG_MAX_CPIO_ARCHIVE_BYTES,
  remainingMembers: number = MACOS_PKG_MAX_CPIO_MEMBERS,
  packageMaxMembers: number = Math.max(
    MACOS_PKG_MAX_CPIO_MEMBERS,
    Math.floor(remainingMembers),
  ),
): Result<ArchiveInventory, MacosPkgParseError> => {
  const compression = detectPayloadCompression(bytes);
  if (compression === "pbzx")
    return err(
      unsupportedInput(
        MACOS_PKG_FORMAT,
        "Payload uses pbzx (xz-chunked) compression, which is unsupported",
        { field: "payload", undecodedContent: true },
      ),
    );
  if (compression === "unsupported")
    return err(
      unsupportedInput(MACOS_PKG_FORMAT, "Archive compression is unsupported", {
        field: "payload",
        undecodedContent: true,
      }),
    );
  const archiveLimit = Math.max(0, Math.floor(maximum));
  if (compression === "gzip-cpio-odc") {
    const inflated = gunzipBounded(bytes, archiveLimit);
    if (!inflated.ok) return inflated;
    return inventoryParsedArchive(
      compression,
      parseCpioOdcPrefix(inflated.value, remainingMembers, packageMaxMembers),
      inflated.value.length,
    );
  }
  if (bytes.length > archiveLimit) return err(cpioArchiveLimit(archiveLimit));
  return inventoryParsedArchive(
    compression,
    parseCpioOdcPrefix(bytes, remainingMembers, packageMaxMembers),
    bytes.length,
  );
};
