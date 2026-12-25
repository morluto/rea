import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import type { FileHandle } from "node:fs/promises";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  malformedArtifactFor,
  truncatedArtifactFor,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
} from "../resources/index.js";
import type { WxapkgReaderLimits } from "../domain/artifactReaderLimits.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { setImmediate } from "node:timers/promises";
import {
  admitWxapkgMemberExtents,
  hasWxapkgEncryptedMagic,
  hasWxapkgMagic,
  WXAPKG_ENCRYPTED_MAGIC,
  readWxapkgHeaderFacts,
  resolveWxapkgIndexLayouts,
  WXAPKG_HEADER_BYTES,
  WXAPKG_MIN_ROW_BYTES,
  type WxapkgIndexLayout,
  type WxapkgIndexLayoutFailure,
} from "../domain/wxapkgFormat.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";

const MAX_MEMBER_NAME_BYTES = 64 * 1024;
const HEADER_PREFIX_BYTES = 64;

export const wxapkgFormatFailure = malformedArtifactFor("wxapkg", "wxapkg");

const wxapkgTruncatedFailure = truncatedArtifactFor("wxapkg", "wxapkg");

const directoryLimit = (limits: WxapkgReaderLimits) => (): Error =>
  artifactReaderLimitFailure(
    "artifact_limits.wxapkg.directory_bytes",
    limits.directory_bytes,
    "bytes",
  );

export interface WxapkgHeader {
  readonly info: number;
  readonly indexLength: number;
  readonly dataLength: number;
  readonly fileCount: number;
  readonly layout:
    | { readonly status: "encrypted" }
    | {
        readonly status: "available";
        readonly indexLayouts: readonly WxapkgIndexLayout[];
      };
}

export interface WxapkgMember {
  readonly offset: number;
  readonly size: number;
  readonly path: string;
  readonly declaredPath: string;
}

export interface WxapkgFileTable {
  readonly members: readonly WxapkgMember[];
  readonly rowsEnd: number;
}

export const readWxapkgHeader = async (
  handle: FileHandle,
  size: number,
  signal?: AbortSignal,
): Promise<WxapkgHeader | undefined> => {
  const prefix = await readArtifactFileBytes(
    "wxapkg",
    handle,
    0,
    Math.min(size, HEADER_PREFIX_BYTES),
    size,
    signal,
  );
  if (
    prefix.length < WXAPKG_ENCRYPTED_MAGIC.length &&
    hasWxapkgEncryptedMagic(prefix, size)
  )
    throw wxapkgTruncatedFailure(
      `V1MMWX magic is cut short: ${String(prefix.length)} bytes available, ${String(WXAPKG_ENCRYPTED_MAGIC.length)} required`,
      {
        offset: 0,
        field: "magic",
        availableBytes: prefix.length,
        requiredBytes: WXAPKG_ENCRYPTED_MAGIC.length,
      },
    );
  if (hasWxapkgEncryptedMagic(prefix, size))
    return {
      info: 0,
      indexLength: 0,
      dataLength: 0,
      fileCount: 0,
      layout: { status: "encrypted" },
    };
  if (prefix.length < WXAPKG_HEADER_BYTES && hasWxapkgMagic(prefix))
    throw wxapkgTruncatedFailure(
      `header is cut short after its magic: ${String(prefix.length)} bytes available, ${String(WXAPKG_HEADER_BYTES)} required`,
      {
        offset: 0,
        field: "header",
        availableBytes: prefix.length,
        requiredBytes: WXAPKG_HEADER_BYTES,
      },
    );
  const facts = readWxapkgHeaderFacts(prefix);
  if (facts === undefined) return undefined;
  const indexes = resolveWxapkgIndexLayouts(facts, size);
  if (!indexes.ok) throw wxapkgIndexLayoutFailure(indexes.error);
  return {
    ...facts,
    layout: { status: "available", indexLayouts: indexes.value },
  };
};

const wxapkgIndexLayoutFailure = (
  failure: WxapkgIndexLayoutFailure,
): ArtifactReaderFailure =>
  wxapkgTruncatedFailure(
    failure._tag === "DataRegionExceedsFile"
      ? "declared data region exceeds the file"
      : "declared member table exceeds the file",
    {
      offset: failure.offset,
      field:
        failure._tag === "DataRegionExceedsFile"
          ? "data-region"
          : "member-table",
      availableBytes: failure.availableBytes,
      ...(failure.requiredBytes === undefined
        ? {}
        : { requiredBytes: failure.requiredBytes }),
    },
  );

export const readWxapkgFileTable = async (
  handle: FileHandle,
  header: WxapkgHeader,
  size: number,
  limits: WxapkgReaderLimits,
  signal?: AbortSignal,
): Promise<WxapkgFileTable> => {
  const layout = header.layout;
  if (layout.status !== "available")
    throw new ArtifactReaderFailure(
      "unavailable",
      "wxapkg directory is encrypted",
    );
  const indexLayouts = layout.indexLayouts;
  let readBytes = 0;
  let tableStart: number | undefined;
  for (const indexLayout of indexLayouts) {
    if (tableStart === undefined) tableStart = indexLayout.tableStart;
    if (indexLayout.tableBytes > readBytes) readBytes = indexLayout.tableBytes;
  }
  if (tableStart === undefined)
    throw wxapkgTruncatedFailure("declared member table exceeds the file", {
      offset: WXAPKG_HEADER_BYTES,
      field: "member-table",
      availableBytes: Math.max(0, size - WXAPKG_HEADER_BYTES),
      requiredBytes: header.fileCount * WXAPKG_MIN_ROW_BYTES,
    });
  if (readBytes > limits.table_bytes)
    throw artifactReaderLimitFailure(
      "artifact_limits.wxapkg.table_bytes",
      limits.table_bytes,
      "bytes",
      readBytes,
    );
  const budget = new Budget(limits.directory_bytes);
  const exhausted = directoryLimit(limits);
  budget.charge(readBytes, exhausted);
  const table = await readArtifactFileBytes(
    "wxapkg",
    handle,
    tableStart,
    readBytes,
    size,
    signal,
  );
  if (table.length < header.fileCount * WXAPKG_MIN_ROW_BYTES)
    throw wxapkgTruncatedFailure("member table is truncated", {
      offset: tableStart,
      field: "member-table",
      availableBytes: table.length,
      requiredBytes: header.fileCount * WXAPKG_MIN_ROW_BYTES,
    });
  const reader = new BinaryReader(table, false, "wxapkg");
  const members: WxapkgMember[] = [];
  let cursor = 0;
  for (let index = 0; index < header.fileCount; index++) {
    if (index % 256 === 0) await setImmediate();
    assertArtifactReadActive(signal);
    if (cursor + 4 > table.length)
      throw wxapkgTruncatedFailure("member row is truncated", {
        offset: tableStart + cursor,
        field: "member-row",
        availableBytes: table.length - cursor,
        requiredBytes: 4,
      });
    const nameLength = reader.u32(cursor);
    cursor += 4;
    if (
      nameLength === 0 ||
      nameLength > MAX_MEMBER_NAME_BYTES ||
      cursor + nameLength + 8 > table.length
    )
      throw wxapkgFormatFailure("member row exceeds the table");
    budget.charge(512 + nameLength * 24, exhausted);
    let declaredPath: string;
    try {
      declaredPath = decodeStrictUtf8(
        table.subarray(cursor, cursor + nameLength),
        "preserve",
      );
    } catch (cause: unknown) {
      throw malformedArtifact(
        "wxapkg",
        "wxapkg member path is not valid UTF-8",
        {
          cause,
          field: "member-path",
        },
      );
    }
    cursor += nameLength;
    const offset = reader.u32(cursor);
    const sizeMember = reader.u32(cursor + 4);
    cursor += 8;
    const path = declaredPath.startsWith("/")
      ? declaredPath.slice(1)
      : declaredPath;
    if (path.length === 0)
      throw wxapkgFormatFailure("member name has no package-relative path");
    members.push({ offset, size: sizeMember, path, declaredPath });
  }
  const admitted = admitWxapkgMemberExtents(indexLayouts, cursor, members);
  if (!admitted.ok) {
    switch (admitted.error._tag) {
      case "TruncatedRows":
        throw wxapkgTruncatedFailure("member table is truncated", {
          offset: tableStart,
          field: "member-table",
          availableBytes: admitted.error.availableBytes,
          requiredBytes: admitted.error.requiredBytes,
        });
      case "MemberOutsideDataRegion":
        throw wxapkgFormatFailure(
          `member exceeds the data region: ${admitted.error.member.path}`,
        );
      case "ConflictingMemberExtents":
        throw wxapkgFormatFailure(
          "no single declared data region contains all member extents",
        );
    }
  }
  return { members, rowsEnd: tableStart + cursor };
};
