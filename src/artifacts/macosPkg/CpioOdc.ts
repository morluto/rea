import { appendToMapList } from "../../domain/appendToMapList.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  inflateGzipMembers,
  type GzipFailure,
} from "../../domain/compression/gzipMember.js";
import type { CPIO_COMPRESSIONS } from "../../domain/formatMetadata/macosPkgMetadata.js";
import { withoutRedundantSegments } from "../../resources/index.js";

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

export const CPIO_ODC_MAGIC = "070707";
export const CPIO_ODC_HEADER_BYTES = 76;
export const PBZX_MAGIC = Buffer.from("pbzx");
export const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

const CPIO_ODC_MAGIC_BYTES = Buffer.from(CPIO_ODC_MAGIC);
const hasOdcMagic = (bytes: Buffer): boolean =>
  bytes.subarray(0, CPIO_ODC_MAGIC_BYTES.length).equals(CPIO_ODC_MAGIC_BYTES);
const endsInsideMagic = (bytes: Buffer, magic: Buffer): boolean =>
  bytes.length > 0 &&
  bytes.length < magic.length &&
  magic.subarray(0, bytes.length).equals(bytes);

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

export type PayloadCompression = (typeof CPIO_COMPRESSIONS)[number];

export const detectPayloadCompression = (bytes: Buffer): PayloadCompression => {
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(PBZX_MAGIC))
    return "pbzx";
  if (
    bytes.subarray(0, GZIP_MAGIC.length).equals(GZIP_MAGIC) ||
    endsInsideMagic(bytes, GZIP_MAGIC)
  )
    return "gzip-cpio-odc";
  if (hasOdcMagic(bytes) || endsInsideMagic(bytes, CPIO_ODC_MAGIC_BYTES))
    return "cpio-odc";
  return "unsupported";
};

const octalField = (
  header: Buffer,
  start: number,
  width: number,
  field: string,
): Result<number, MacosPkgParseError> => {
  const text = header.toString("latin1", start, start + width);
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

interface LinkMember {
  readonly index: number;
  readonly name: string;
  readonly base: string | null;
  readonly metadataHeader: boolean;
  readonly linkCount: number;
}

const withholdEmptyLinks = (
  members: CpioMember[],
  records: readonly LinkRecord[],
): void => {
  for (const { index } of records) {
    const member = members[index]!;
    if (member.size === 0) members[index] = { ...member, contents: null };
  }
};

const resolveLinkGroup = (
  members: CpioMember[],
  group: readonly LinkMember[],
): number => {
  const bodies = group.map(({ index }) => members[index]!.contents!);
  const body = bodies.find((contents) => contents.length > 0);
  if (body === undefined) return 0;
  const agrees = bodies.every(
    (contents) => contents.length === 0 || contents.equals(body),
  );
  let aliasBytes = 0;
  for (const { index } of group) {
    const member = members[index]!;
    if (member.size !== 0) continue;
    if (agrees) {
      members[index] = { ...member, size: body.length, contents: body };
      aliasBytes += body.length;
    } else {
      members[index] = { ...member, contents: null };
    }
  }
  return aliasBytes;
};

const resolveLinkRun = (
  members: CpioMember[],
  run: readonly LinkMember[],
  metadataFor: ReadonlySet<string>,
): number => {
  const count = run[0]!.linkCount;
  const orphan = run.findIndex((record) => record.metadataHeader);
  const prefix = orphan < 0 ? run : run.slice(0, orphan);
  if (orphan >= 0) withholdEmptyLinks(members, run.slice(orphan + 1));
  let data = prefix;
  if (prefix.some(({ name }) => metadataFor.has(name))) {
    const possibleMetadata = prefix.filter(
      ({ index, base }) => base !== null && members[index]!.size === 0,
    );
    if (possibleMetadata.length > 0) {
      const sidecars = new Set(possibleMetadata);
      data = prefix.filter((record) => !sidecars.has(record));
      const names = new Set(data.map(({ name }) => name));
      if (
        data.length !== count ||
        names.size !== data.length ||
        new Set(possibleMetadata.map(({ base }) => base)).size !==
          possibleMetadata.length ||
        possibleMetadata.some(
          ({ base }) => !names.has(base!) || metadataFor.has(base!),
        )
      ) {
        const firstOptional = prefix.indexOf(possibleMetadata[0]!);
        const boundary = firstOptional - (firstOptional % count);
        if (data.some(({ index }) => members[index]!.size > 0))
          withholdEmptyLinks(members, prefix.slice(boundary));
        data = prefix.slice(0, boundary);
      }
    }
  }
  if (orphan >= 0 && data.length % count !== 0)
    withholdEmptyLinks(
      members,
      data.slice(data.length - (data.length % count)),
    );
  let aliasBytes = 0;
  for (let start = 0; start + count <= data.length; start += count)
    aliasBytes += resolveLinkGroup(members, data.slice(start, start + count));
  return aliasBytes;
};

const resolveHardLinks = (
  members: CpioMember[],
  records: readonly LinkRecord[],
): number => {
  const links = records.map(({ index, linkCount }) => {
    const member = members[index]!;
    const name = withoutRedundantSegments(member.name);
    const leaf = name.lastIndexOf("/") + 1;
    const base = name.startsWith("._", leaf)
      ? name.slice(0, leaf) + name.slice(leaf + 2)
      : null;
    const metadataHeader =
      base !== null && hasAppleDoubleHeader(member.contents);
    return { index, linkCount, name, base, metadataHeader };
  });
  const names = new Set(
    links.filter((record) => !record.metadataHeader).map(({ name }) => name),
  );
  const metadataFor = new Set<string>();
  const regular = links.filter((record) => {
    if (
      !record.metadataHeader ||
      record.base === null ||
      !names.has(record.base)
    )
      return true;
    metadataFor.add(record.base);
    return false;
  });
  let aliasBytes = 0;
  for (let first = 0; first < regular.length;) {
    const record = regular[first]!;
    const member = members[record.index]!;
    let end = first + 1;
    while (end < regular.length) {
      const next = regular[end]!;
      const other = members[next.index]!;
      if (
        next.linkCount !== record.linkCount ||
        other.mode !== member.mode ||
        other.uid !== member.uid ||
        other.gid !== member.gid
      )
        break;
      end++;
    }
    aliasBytes += resolveLinkRun(
      members,
      regular.slice(first, end),
      metadataFor,
    );
    first = end;
  }
  return aliasBytes;
};

export interface CpioOdcPrefix {
  readonly members: readonly CpioMember[];
  readonly aliasBytes: number;
  readonly failure: MacosPkgParseError | null;
}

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
  const finish = (failure: CpioOdcPrefix["failure"]): CpioOdcPrefix => {
    let aliasBytes = 0;
    for (const records of hardLinks.values())
      aliasBytes += resolveHardLinks(members, records);
    return { members, aliasBytes, failure };
  };
  const effectiveMax = Math.max(0, Math.floor(packageMaxMembers));
  const memberLimit = Math.max(
    0,
    Math.min(Math.floor(remainingMembers), effectiveMax),
  );
  let cursor = 0;
  for (;;) {
    if (cursor + CPIO_ODC_HEADER_BYTES > bytes.length)
      return finish(
        truncatedInput(MACOS_PKG_FORMAT, "cpio odc header is truncated", {
          field: "cpio",
          offset: cursor,
          extent: {
            availableBytes: bytes.length - cursor,
            requiredBytes: CPIO_ODC_HEADER_BYTES,
          },
        }),
      );
    const header = bytes.subarray(cursor, cursor + CPIO_ODC_HEADER_BYTES);
    if (!hasOdcMagic(header))
      return finish(
        malformedInput(
          MACOS_PKG_FORMAT,
          `cpio odc magic mismatch at offset ${String(cursor)}`,
          { field: "cpio", offset: cursor },
        ),
      );
    for (const [offset, width, field] of [
      [6, 6, "dev"],
      [12, 6, "ino"],
      [36, 6, "nlink"],
      [42, 6, "rdev"],
      [48, 11, "mtime"],
    ] as const) {
      const value = octalField(header, offset, width, field);
      if (!value.ok) return finish(value.error);
    }
    const mode = octalField(header, 18, 6, "mode");
    if (!mode.ok) return finish(mode.error);
    const uid = octalField(header, 24, 6, "uid");
    if (!uid.ok) return finish(uid.error);
    const gid = octalField(header, 30, 6, "gid");
    if (!gid.ok) return finish(gid.error);
    const namesizeOffset = 59;
    const namesize = octalField(header, namesizeOffset, 6, "namesize");
    if (!namesize.ok) return finish(namesize.error);
    const filesize = octalField(header, 65, 11, "filesize");
    if (!filesize.ok) return finish(filesize.error);
    if (namesize.value === 0)
      return finish(
        malformedInput(
          MACOS_PKG_FORMAT,
          "cpio odc namesize 0 leaves no room for the terminating NUL",
          { field: "namesize", offset: cursor + namesizeOffset },
        ),
      );
    if (namesize.value > MACOS_PKG_MAX_CPIO_NAME_BYTES)
      return finish(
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
      return finish(
        truncatedInput(MACOS_PKG_FORMAT, "cpio odc name is truncated", {
          field: "name",
          offset: cursor,
          extent: {
            availableBytes: bytes.length - cursor,
            requiredBytes: namesize.value,
          },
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
      return finish(
        malformedInput(
          MACOS_PKG_FORMAT,
          `cpio odc member name at offset ${String(nameOffset)} is not valid UTF-8`,
          { field: "name", offset: nameOffset, cause },
        ),
      );
    }
    if (nul !== nameBytes.length - 1)
      return finish(
        malformedInput(
          MACOS_PKG_FORMAT,
          `cpio odc ${name === TRAILER ? "trailer" : "member"} name is not exactly NUL-terminated`,
          { field: "name", offset: nameOffset },
        ),
      );
    if (name === TRAILER) {
      if (filesize.value !== 0)
        return finish(
          malformedInput(
            MACOS_PKG_FORMAT,
            "cpio odc trailer declares a non-zero size",
            {
              field: "cpio",
              offset: cursor,
            },
          ),
        );
      return finish(unreadTail(bytes, cursor, "cpio odc", "trailer", "cpio"));
    }
    if (cursor + filesize.value > bytes.length)
      return finish(
        truncatedInput(
          MACOS_PKG_FORMAT,
          `cpio odc member ${name} is truncated`,
          {
            field: "filesize",
            offset: cursor,
            extent: {
              availableBytes: bytes.length - cursor,
              requiredBytes: filesize.value,
            },
          },
        ),
      );
    if (members.length >= memberLimit)
      return finish(
        macosPkgLimitFailure(
          memberLimit < effectiveMax
            ? `cpio odc archives exceed the ${String(effectiveMax)}-member package allowance; raise artifact_limits.expanded_bytes to admit more cpio members`
            : `cpio odc archive declares more than ${String(effectiveMax)} members; raise artifact_limits.expanded_bytes to admit more cpio members`,
          { name: "macos_pkg_cpio_members", maximum: effectiveMax },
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
        return finish(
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
      if (!links.ok) return finish(links.error);
      const device = octalField(header, 6, 6, "dev");
      if (!device.ok) return finish(device.error);
      const inode = octalField(header, 12, 6, "ino");
      if (!inode.ok) return finish(inode.error);
      if (links.value > 1) {
        const key = `${String(device.value)}:${String(inode.value)}`;
        appendToMapList(hardLinks, key, {
          index: members.length,
          linkCount: links.value,
        });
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

const cpioArchiveLimit = (maximum: number): MacosPkgParseError =>
  macosPkgLimitFailure(
    `cpio archive exceeds the ${String(maximum)}-byte decode allowance; raise artifact_limits.expanded_bytes to admit larger Scripts/Payload archives`,
    { name: "macos_pkg_cpio_archive_bytes", maximum },
    "cpio",
  );

const gzipRefusal = (
  failure: GzipFailure,
  limit: number,
): MacosPkgParseError => {
  if (failure === "too_large")
    return macosPkgLimitFailure(
      `gzip payload exceeds the ${String(limit)}-byte decode allowance; raise artifact_limits.expanded_bytes to admit larger Scripts/Payload archives`,
      { name: "macos_pkg_cpio_archive_bytes", maximum: limit },
      "gzip",
    );
  return failure === "truncated"
    ? truncatedInput(
        MACOS_PKG_FORMAT,
        "gzip payload is truncated before the gzip stream ends",
        { field: "gzip" },
      )
    : malformedInput(MACOS_PKG_FORMAT, "gzip payload is not valid gzip data", {
        field: "gzip",
      });
};

const unreadTail = (
  bytes: Buffer,
  end: number,
  source: string,
  terminator: string,
  field: string,
): MacosPkgParseError | null => {
  let offset = end;
  while (offset < bytes.length && bytes[offset] === 0) offset++;
  return offset === bytes.length
    ? null
    : malformedInput(
        MACOS_PKG_FORMAT,
        `${source} has non-zero data at offset ${String(offset)} after its ${terminator}; remaining bytes were not inventoried`,
        { field, offset },
      );
};

export interface ArchiveInventory {
  readonly compression: PayloadCompression;
  readonly members: readonly CpioMember[];
  readonly decodedBytes: number;
  readonly aliasBytes: number;
  readonly partialFailures: readonly MacosPkgParseError[];
}

const inventoryParsedArchive = (
  compression: PayloadCompression,
  parsed: CpioOdcPrefix,
  decodedBytes: number,
  tailFailure: MacosPkgParseError | null,
): Result<ArchiveInventory, MacosPkgParseError> => {
  if (
    parsed.failure !== null &&
    parsed.members.length === 0 &&
    tailFailure === null
  )
    return err(parsed.failure);
  return ok({
    compression,
    members: parsed.members,
    decodedBytes,
    aliasBytes: parsed.aliasBytes,
    partialFailures: [parsed.failure, tailFailure].filter(
      (failure) => failure !== null,
    ),
  });
};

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
  let decoded = bytes;
  let tailFailure: MacosPkgParseError | null = null;
  if (compression === "gzip-cpio-odc") {
    const inflated = inflateGzipMembers(bytes, archiveLimit);
    if (!inflated.ok) return err(gzipRefusal(inflated.error, archiveLimit));
    decoded = inflated.value.output;
    tailFailure = unreadTail(
      bytes,
      inflated.value.end,
      "gzip payload",
      "gzip stream",
      "gzip",
    );
  } else if (bytes.length > archiveLimit)
    return err(cpioArchiveLimit(archiveLimit));
  return inventoryParsedArchive(
    compression,
    parseCpioOdcPrefix(decoded, remainingMembers, packageMaxMembers),
    decoded.length,
    tailFailure,
  );
};
