/**
 * ISO 9660 directory members: the records of one file or directory grouped,
 * their identifiers decoded, and the path segments inventory lists them by.
 */
import { hasControlCharacter } from "../controlCharacter.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import { win32 } from "node:path";

import { byteToHex } from "../../kernel/byteToHex.js";
import { unpairedSurrogateIndex } from "../../kernel/hasUnpairedSurrogate.js";
import { logicalPathNfc } from "../artifactIdentity.js";
import type { ParseFailureError } from "../parseFailure.js";
import {
  bothEndianHalves,
  extentOf,
  ISO9660_DIRECTORY_RECORD_HEADER_BYTES,
  ISO9660_FLAG_DIRECTORY,
  ISO9660_FLAG_MULTI_EXTENT,
  ISO9660_MANDATORY_RECORDS,
  ISO9660_SECTOR_BYTES,
  iso9660Malformed,
  type Iso9660DirectoryRecord,
  type Iso9660DirectoryStep,
  type Iso9660Extent,
  type Iso9660ExtentLayout,
} from "./iso9660Structures.js";

// ECMA-119 §10.2 permits the protection and multi-extent bits to vary.
const SHARED_SECTION_FLAGS = 0x6f;
const FLAG_HIDDEN = 0x01;
const FLAG_ASSOCIATED = 0x04;

export interface Iso9660DataLengthDisagreement {
  readonly recordOffset: number;
  readonly littleEndian: number;
  readonly bigEndian: number;
}

export interface Iso9660Member {
  readonly recordOffset: number;
  readonly identifier: string;
  readonly name: string;
  readonly rockRidgeName?: string;
  readonly rockRidgeContinuation?: Iso9660PendingAlternateName;
  readonly directory: boolean;
  readonly flags: number;
  readonly recordingDate: string | null;
  readonly fileUnitSize: number;
  readonly interleaveGapSize: number;
  readonly extents: readonly Iso9660Extent[];
  readonly dataLength: number;
  readonly dataLengthDisagreements: readonly Iso9660DataLengthDisagreement[];
  readonly layout: Iso9660ExtentLayout;
  /**
   * `ucs-2` for Joliet identifiers; `ascii` for primary identifiers within
   * 7-bit ASCII; `undeclared` when a primary identifier has bytes above 0x7F,
   * which ECMA-119 character sets do not define, so they are shown as Latin-1.
   */
  readonly identifierCharset: "ascii" | "ucs-2" | "undeclared";
}

const decodeJolietIdentifier = (record: Iso9660DirectoryRecord): string => {
  const { identifier } = record;
  if (identifier.length % 2 !== 0)
    throw iso9660Malformed(
      "Joliet identifier has an odd byte length",
      record.offset + 32,
      "identifier_length",
    );
  const name = Buffer.from(identifier).swap16().toString("utf16le");
  const invalidUnit = unpairedSurrogateIndex(name);
  if (invalidUnit !== -1)
    throw iso9660Malformed(
      "Joliet identifier contains an unpaired surrogate code unit",
      record.offset + ISO9660_DIRECTORY_RECORD_HEADER_BYTES + 2 * invalidUnit,
      "file_identifier",
    );
  return name;
};

const memberName = (identifier: string, directory: boolean): string => {
  if (directory) return identifier;
  const unversioned = identifier.replace(/;\d+$/u, "");
  return unversioned.endsWith(".") && !unversioned.endsWith("..")
    ? unversioned.slice(0, -1)
    : unversioned;
};

const extentLayout = (
  layout: Iso9660ExtentLayout,
  previous: Iso9660Extent | undefined,
  next: Iso9660Extent,
): Iso9660ExtentLayout => {
  if (next.fileUnitSize !== 0) return "interleaved";
  if (
    layout === "contiguous" &&
    previous !== undefined &&
    (next.extendedAttributeLength !== 0 ||
      previous.dataLength % ISO9660_SECTOR_BYTES !== 0 ||
      next.dataOffset !== previous.dataOffset + previous.dataLength)
  )
    return "fragmented";
  return layout;
};

const SUSP_SP = Buffer.from([0x53, 0x50, 7, 1, 0xbe, 0xef]);

const iso9660SuspSkip = (systemUse: Buffer): number | undefined => {
  for (const offset of [0, 14]) {
    if (
      systemUse.subarray(offset, offset + 6).equals(SUSP_SP) &&
      offset + 6 < systemUse.length
    )
      return systemUse[offset + 6];
  }
  return undefined;
};

export interface Iso9660ContinuationArea {
  readonly block: number;
  readonly offset: number;
  readonly length: number;
  readonly halvesDisagree: boolean;
}

export interface Iso9660PendingAlternateName {
  readonly parts: readonly Buffer[];
  readonly continuation: Iso9660ContinuationArea;
}

export type Iso9660AlternateNameStep =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "none" }
  | {
      readonly kind: "continued";
      readonly pending: Iso9660PendingAlternateName;
    };

const NO_ALTERNATE_NAME = { kind: "none" } as const;
const SUSP_CE_BYTES = 28;

const alternateNameStep = (
  area: Buffer,
  start: number,
  collected: readonly Buffer[],
): Iso9660AlternateNameStep => {
  const parts = [...collected];
  let continuation: Iso9660ContinuationArea | undefined;
  for (let at = start; at + 4 <= area.length;) {
    const signature = area.toString("latin1", at, at + 2);
    const length = area[at + 2]!;
    if (length < 4 || at + length > area.length || signature === "ST") break;
    if (signature === "NM") {
      const flags = area[at + 4];
      if (area[at + 3] !== 1 || length < 5 || (flags !== 0 && flags !== 1))
        return NO_ALTERNATE_NAME;
      parts.push(area.subarray(at + 5, at + length));
      if (flags === 0) {
        const name = decodeUtf8PreservingBomOrNull(Buffer.concat(parts));
        return name && !name.includes("/") && !name.includes("\0")
          ? { kind: "name", name }
          : NO_ALTERNATE_NAME;
      }
    } else if (
      signature === "CE" &&
      length === SUSP_CE_BYTES &&
      area[at + 3] === 1
    ) {
      const block = bothEndianHalves(area, at + 4, 4);
      const offset = bothEndianHalves(area, at + 12, 4);
      const size = bothEndianHalves(area, at + 20, 4);
      continuation = {
        block: block.value,
        offset: offset.value,
        length: size.value,
        halvesDisagree:
          block.value !== block.copy ||
          offset.value !== offset.copy ||
          size.value !== size.copy,
      };
    }
    at += length;
  }
  return continuation === undefined
    ? NO_ALTERNATE_NAME
    : { kind: "continued", pending: { parts, continuation } };
};

export const continueIso9660AlternateName = (
  pending: Iso9660PendingAlternateName,
  area: Buffer,
): Iso9660AlternateNameStep => alternateNameStep(area, 0, pending.parts);

const memberOf = (
  first: Iso9660DirectoryRecord,
  joliet: boolean,
  extents: readonly Iso9660Extent[],
  dataLength: number,
  layout: Iso9660ExtentLayout,
  dataLengthDisagreements: readonly Iso9660DataLengthDisagreement[],
  suspSkip: number | undefined,
): Iso9660Member => {
  const identifier = joliet
    ? decodeJolietIdentifier(first)
    : first.identifier.toString("latin1");
  const identifierCharset = joliet
    ? "ucs-2"
    : first.identifier.some((byte) => byte > 0x7f)
      ? "undeclared"
      : "ascii";
  const alternate =
    suspSkip !== undefined && first.systemUse
      ? alternateNameStep(first.systemUse, suspSkip, [])
      : NO_ALTERNATE_NAME;
  const directory = (first.flags & ISO9660_FLAG_DIRECTORY) !== 0;
  return {
    recordOffset: first.offset,
    identifier,
    identifierCharset,
    name: memberName(identifier, directory),
    ...(alternate.kind === "name" ? { rockRidgeName: alternate.name } : {}),
    ...(alternate.kind === "continued"
      ? { rockRidgeContinuation: alternate.pending }
      : {}),
    directory,
    flags: first.flags,
    recordingDate: first.recordingDate,
    fileUnitSize: first.fileUnitSize,
    interleaveGapSize: first.interleaveGapSize,
    extents,
    dataLength,
    dataLengthDisagreements,
    layout,
  };
};

export function* groupIso9660Members(
  steps: Iterable<Iso9660DirectoryStep>,
  joliet: boolean,
  admitExtent?: (extent: Iso9660Extent) => void,
  observeDirectoryDisagreement?: (
    disagreement: Iso9660DataLengthDisagreement,
    role: "." | "..",
  ) => void,
  systemUse?: number | "primary-root",
): Generator<Iso9660Member | undefined, number | undefined> {
  let suspSkip = typeof systemUse === "number" ? systemUse : undefined;
  let first: Iso9660DirectoryRecord | undefined;
  let extents: Iso9660Extent[] = [];
  let dataLength = 0;
  let disagreements: Iso9660DataLengthDisagreement[] = [];
  let layout: Iso9660ExtentLayout = "contiguous";
  let position = 0;
  for (const step of steps) {
    if (step.kind === "padding") {
      yield undefined;
      continue;
    }
    const { record } = step;
    const disagreement =
      record.dataLengthBigEndian === null
        ? undefined
        : {
            recordOffset: record.offset,
            littleEndian: record.dataLength,
            bigEndian: record.dataLengthBigEndian,
          };
    if (position++ < ISO9660_MANDATORY_RECORDS) {
      if (position === 1 && systemUse === "primary-root" && record.systemUse)
        suspSkip = iso9660SuspSkip(record.systemUse);
      if (disagreement !== undefined)
        observeDirectoryDisagreement?.(
          disagreement,
          position === 1 ? "." : "..",
        );
      yield undefined;
      continue;
    }
    if (first !== undefined && !record.identifier.equals(first.identifier))
      throw unterminatedMultiExtent(extents.at(-1)!.recordOffset);
    const continued = (record.flags & ISO9660_FLAG_MULTI_EXTENT) !== 0;
    if (
      first !== undefined &&
      ((record.flags ^ first.flags) & SHARED_SECTION_FLAGS) !== 0
    )
      throw iso9660Malformed(
        `a multi-extent file section's file flags 0x${byteToHex(record.flags)} disagree with its first section's 0x${byteToHex(first.flags)}`,
        record.offset + 25,
        "file_flags",
      );
    first ??= record;
    const extent = extentOf(record);
    admitExtent?.(extent);
    layout = extentLayout(layout, extents.at(-1), extent);
    extents.push(extent);
    dataLength += extent.dataLength;
    if (disagreement !== undefined) disagreements.push(disagreement);
    if (continued) {
      yield undefined;
      continue;
    }
    yield memberOf(
      first,
      joliet,
      extents,
      dataLength,
      layout,
      disagreements,
      suspSkip,
    );
    first = undefined;
    extents = [];
    dataLength = 0;
    disagreements = [];
    layout = "contiguous";
  }
  if (first !== undefined)
    throw unterminatedMultiExtent(extents.at(-1)!.recordOffset);
  return suspSkip;
}

const unterminatedMultiExtent = (
  recordOffset: number,
): ParseFailureError<"malformed"> =>
  iso9660Malformed(
    "a multi-extent file ends without its final record",
    recordOffset + 25,
    "file_flags",
  );

export const iso9660MemberIsHidden = (member: Iso9660Member): boolean =>
  (member.flags & FLAG_HIDDEN) !== 0;

export const iso9660MemberIsAssociated = (member: Iso9660Member): boolean =>
  (member.flags & FLAG_ASSOCIATED) !== 0;

const unsafeSegment = (name: string): boolean =>
  name.length === 0 ||
  name === "." ||
  name === ".." ||
  name.includes("/") ||
  name.includes("\\") ||
  hasControlCharacter(name);

export const iso9660PathSegment = (
  name: string,
  index: number,
  used: Set<string>,
  rootDirectory = false,
): { readonly segment: string; readonly renamed: boolean } => {
  const renamed =
    unsafeSegment(name) || (rootDirectory && win32.isAbsolute(`${name}/`));
  const base = renamed ? `entry-${String(index)}` : logicalPathNfc(name);
  let unique = used.has(base) ? `${base}-${String(index)}` : base;
  let extra = 2;
  while (used.has(unique)) {
    unique = `${base}-${String(index)}-${String(extra)}`;
    extra += 1;
  }
  used.add(unique);
  return { segment: unique, renamed };
};
