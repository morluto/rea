import { BinaryReader } from "./binaryContainer.js";
import { err, ok, type Result } from "./result.js";

export const WXAPKG_FIRST_MARK = 0xbe;
export const WXAPKG_LAST_MARK = 0xed;
export const WXAPKG_HEADER_BYTES = 18;
const WXAPKG_LAST_MARK_OFFSET = 13;

export const WXAPKG_MIN_ROW_BYTES = 12;

const WXAPKG_MEMBER_COUNT_BYTES = 4;

export const WXAPKG_ENCRYPTED_MAGIC = Buffer.from("V1MMWX", "latin1");

export const hasWxapkgEncryptedMagic = (
  bytes: Uint8Array,
  fileSize: number,
): boolean => {
  const observed = bytes.subarray(0, WXAPKG_ENCRYPTED_MAGIC.length);
  const complete = observed.length === WXAPKG_ENCRYPTED_MAGIC.length;
  return (
    (complete ||
      (fileSize === WXAPKG_ENCRYPTED_MAGIC.length - 1 &&
        observed.length === fileSize)) &&
    WXAPKG_ENCRYPTED_MAGIC.subarray(0, observed.length).equals(observed)
  );
};

export const hasWxapkgMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= WXAPKG_LAST_MARK_OFFSET + 1 &&
  bytes[0] === WXAPKG_FIRST_MARK &&
  bytes[WXAPKG_LAST_MARK_OFFSET] === WXAPKG_LAST_MARK;

export const hasWxapkgHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= WXAPKG_HEADER_BYTES && hasWxapkgMagic(bytes);

export interface WxapkgHeaderFacts {
  readonly info: number;
  readonly indexLength: number;
  readonly dataLength: number;
  readonly fileCount: number;
}

export const readWxapkgHeaderFacts = (
  bytes: Uint8Array,
): WxapkgHeaderFacts | undefined => {
  if (!hasWxapkgHeader(bytes)) return undefined;
  const reader = BinaryReader.fromView(bytes, false, "wxapkg");
  const info = reader.u32(1);
  const indexLength = reader.u32(5);
  const dataLength = reader.u32(9);
  const fileCount = reader.u32(14);
  if (fileCount === 0 || indexLength < fileCount * WXAPKG_MIN_ROW_BYTES)
    return undefined;
  return { info, indexLength, dataLength, fileCount };
};

export interface WxapkgIndexLayout {
  readonly tableStart: number;
  readonly tableBytes: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

export type WxapkgIndexLayoutFailure =
  | {
      readonly _tag: "IndexExceedsFile";
      readonly offset: number;
      readonly availableBytes: number;
      readonly requiredBytes?: number;
    }
  | {
      readonly _tag: "DataRegionExceedsFile";
      readonly offset: number;
      readonly availableBytes: number;
      readonly requiredBytes?: number;
    };

const spanEnd = (start: number, length: number): number | undefined => {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    length < 0
  )
    return undefined;
  const end = start + length;
  return Number.isSafeInteger(end) ? end : undefined;
};

type WxapkgIndexLayoutIssue =
  | { readonly issue: "too-small" }
  | { readonly issue: "index-outside"; readonly tableBytes: number }
  | { readonly issue: "data-outside"; readonly dataStart: number };

const indexLayout = (
  facts: WxapkgHeaderFacts,
  fileSize: number,
  includedCountBytes: number,
): WxapkgIndexLayout | WxapkgIndexLayoutIssue => {
  if (
    !Number.isSafeInteger(facts.indexLength) ||
    !Number.isSafeInteger(facts.fileCount) ||
    facts.fileCount < 0 ||
    facts.indexLength < includedCountBytes
  )
    return { issue: "too-small" };
  const tableBytes = facts.indexLength - includedCountBytes;
  if (tableBytes < facts.fileCount * WXAPKG_MIN_ROW_BYTES)
    return { issue: "too-small" };
  const dataStart = spanEnd(WXAPKG_HEADER_BYTES, tableBytes);
  if (dataStart === undefined || dataStart > fileSize)
    return { issue: "index-outside", tableBytes };
  const dataEnd = spanEnd(dataStart, facts.dataLength);
  if (dataEnd === undefined || dataEnd > fileSize)
    return { issue: "data-outside", dataStart };
  return { tableStart: WXAPKG_HEADER_BYTES, tableBytes, dataStart, dataEnd };
};

export const resolveWxapkgIndexLayouts = (
  facts: WxapkgHeaderFacts,
  fileSize: number,
): Result<readonly WxapkgIndexLayout[], WxapkgIndexLayoutFailure> => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    return err({
      _tag: "IndexExceedsFile",
      offset: WXAPKG_HEADER_BYTES,
      availableBytes: 0,
    });
  const described = [WXAPKG_MEMBER_COUNT_BYTES, 0].map((included) =>
    indexLayout(facts, fileSize, included),
  );
  const admissible = described.filter(
    (layout): layout is WxapkgIndexLayout => !("issue" in layout),
  );
  if (admissible.length === 0) {
    const dataOutside = described.find(
      (
        layout,
      ): layout is {
        readonly issue: "data-outside";
        readonly dataStart: number;
      } => "issue" in layout && layout.issue === "data-outside",
    );
    if (dataOutside !== undefined)
      return err({
        _tag: "DataRegionExceedsFile",
        offset: dataOutside.dataStart,
        availableBytes: fileSize - dataOutside.dataStart,
        ...(Number.isSafeInteger(facts.dataLength) && facts.dataLength >= 0
          ? { requiredBytes: facts.dataLength }
          : {}),
      });
    const indexOutside = described.find(
      (
        layout,
      ): layout is {
        readonly issue: "index-outside";
        readonly tableBytes: number;
      } => "issue" in layout && layout.issue === "index-outside",
    );
    return err({
      _tag: "IndexExceedsFile",
      offset: WXAPKG_HEADER_BYTES,
      availableBytes: Math.max(0, fileSize - WXAPKG_HEADER_BYTES),
      ...(indexOutside === undefined
        ? {}
        : { requiredBytes: indexOutside.tableBytes }),
    });
  }
  return ok(admissible);
};

const memberFitsIndex = (
  layout: WxapkgIndexLayout,
  member: { readonly offset: number; readonly size: number },
): boolean => {
  const extentEnd = member.offset + member.size;
  return (
    member.offset >= layout.dataStart &&
    extentEnd <= layout.dataEnd &&
    extentEnd >= member.offset
  );
};

type WxapkgMemberExtentFailure<Member> =
  | {
      readonly _tag: "TruncatedRows";
      readonly availableBytes: number;
      readonly requiredBytes: number;
    }
  | { readonly _tag: "MemberOutsideDataRegion"; readonly member: Member }
  | { readonly _tag: "ConflictingMemberExtents" };

export const admitWxapkgMemberExtents = <
  Member extends { readonly offset: number; readonly size: number },
>(
  layouts: readonly WxapkgIndexLayout[],
  consumedRowBytes: number,
  members: readonly Member[],
): Result<void, WxapkgMemberExtentFailure<Member>> => {
  const candidates = layouts.filter(
    (layout) => layout.tableBytes >= consumedRowBytes,
  );
  if (candidates.length === 0)
    return err({
      _tag: "TruncatedRows",
      availableBytes: Math.max(
        0,
        ...layouts.map((layout) => layout.tableBytes),
      ),
      requiredBytes: consumedRowBytes,
    });
  if (
    candidates.some((layout) =>
      members.every((member) => memberFitsIndex(layout, member)),
    )
  )
    return ok(undefined);
  const outside = members.find((member) =>
    candidates.every((layout) => !memberFitsIndex(layout, member)),
  );
  return outside !== undefined
    ? err({ _tag: "MemberOutsideDataRegion", member: outside })
    : err({ _tag: "ConflictingMemberExtents" });
};
