import { setImmediate } from "node:timers/promises";

import { bufferView } from "../../domain/binaryContainer.js";
import { Budget } from "../../domain/budget.js";
import { malformedInput, truncatedInput } from "../../domain/parseFailure.js";
import { isStrictUtf8 } from "../../domain/strictUtf8.js";
import {
  canonicalTarTypeflag,
  isTarDirectoryHeader,
  parsePaxRecords,
  parseTarHeaderBlock,
  sparsePaxDialect,
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  tarHeaderDialect,
  tarPaddedSize,
  tarStoredDataBytes,
  type TarHeaderDialect,
  type TarPaxHeader,
  type TarPaxRecords,
} from "../../domain/tarFormat.js";
import type {
  ArtifactLinkTarget,
  ArtifactTraversalOmissionKind,
} from "../../domain/artifactGraph.js";
import type { TarReaderLimits } from "../../domain/artifactReaderLimits.js";
import {
  artifactReaderLimitFailure,
  artifactParseFailure,
  assertArtifactReadActive,
  withoutRedundantSegments,
} from "../../resources/index.js";
import {
  countNonZeroBytes,
  TarStreamEnded,
  type TarByteStream,
  type TrailingCarrierBytes,
} from "./TarByteStream.js";

const MEMBER_OVERHEAD_BYTES = 512;
const PAX_ENTRY_OVERHEAD_BYTES = 64;
const SCAN_CHUNK_BYTES = 64 * 1024;

export interface TarMember {
  readonly kind: "file" | "directory" | "symlink";
  readonly path: string;
  readonly sourcePath: string;
  readonly headerOffset: number;
  readonly dataOffset: number;
  readonly size: number;
  readonly typeflag: string;
  readonly mode: number;
  readonly uid: number | null;
  readonly gid: number | null;
  readonly mtime: number | null;
  readonly uname: string | null;
  readonly gname: string | null;
  readonly linkName: string | null;
  readonly linkTarget?: ArtifactLinkTarget;
  readonly limitations: readonly string[];
}

export interface TarEntryReading {
  readonly name: string;
  readonly isFile: boolean;
  readonly bodyBytes: number;
}

export interface TarWalkObserver {
  extension(header: Buffer, data: Buffer): void;
  entry(header: Buffer, reading: TarEntryReading): void;
}

export type TarEndState = "end-marker" | "eof" | "malformed" | "truncated";

export interface TarWalk {
  readonly members: readonly TarMember[];
  readonly omissions: readonly {
    readonly path: string;
    readonly kind: ArtifactTraversalOmissionKind;
  }[];
  readonly dialects: readonly TarHeaderDialect[];
  readonly paxHeaders: number;
  readonly endState: TarEndState;
  readonly endOffset: number;
  readonly firstNonzeroPadding: number | undefined;
  readonly trailingNonZeroBytes: number;
  readonly unreportedDumpLists: number;
  readonly prefixedMembers: number;
  readonly streamBytes: number;
  readonly limitations: readonly string[];
}

export const tarWalkCoverageStatus = (
  walk: Pick<
    TarWalk,
    | "endState"
    | "firstNonzeroPadding"
    | "trailingNonZeroBytes"
    | "unreportedDumpLists"
  >,
): "complete" | "unknown" =>
  walk.endState === "end-marker" &&
  walk.firstNonzeroPadding === undefined &&
  walk.trailingNonZeroBytes === 0 &&
  walk.unreportedDumpLists === 0
    ? "complete"
    : "unknown";

const decodeName = (
  bytes: Uint8Array,
  field: string,
  limitations: string[],
): string => {
  const view = bufferView(bytes);
  if (isStrictUtf8(view)) return view.toString("utf8");
  limitations.push(
    `tar ${field} is not UTF-8; decoded as Latin-1; raw hex: ${view.toString("hex")}.`,
  );
  return view.toString("latin1");
};

const safeNumber = (value: bigint): number | null =>
  value <= BigInt(Number.MAX_SAFE_INTEGER) &&
  value >= BigInt(Number.MIN_SAFE_INTEGER)
    ? Number(value)
    : null;

const paxSeconds = (value: string): bigint | undefined =>
  /^-?[0-9]+(?:\.[0-9]+)?$/u.test(value)
    ? BigInt(value.split(".")[0]!)
    : undefined;

const GNU_SPARSE_HEADER_EXTENDED_OFFSET = 482;
const GNU_SPARSE_EXTENSION_EXTENDED_OFFSET = 504;

const skipGnuSparseExtensions = async (
  header: Buffer,
  stream: TarByteStream,
  signal: AbortSignal | undefined,
): Promise<"complete" | "truncated"> => {
  let extended = header[GNU_SPARSE_HEADER_EXTENDED_OFFSET] !== 0;
  while (extended) {
    const block = await stream.read(TAR_BLOCK_BYTES, signal);
    if (block.length < TAR_BLOCK_BYTES) return "truncated";
    extended = block[GNU_SPARSE_EXTENSION_EXTENDED_OFFSET] !== 0;
  }
  return "complete";
};

const paxValue = (
  base: TarPaxRecords,
  records: TarPaxRecords | undefined,
  key: string,
): string | undefined => {
  const value = records?.get(key);
  return value === "" ? undefined : (value ?? base.get(key));
};

interface PaxWarning {
  readonly key: string;
  readonly text: string;
  readonly bytes: number;
}

const paxWarnings = (
  pax: TarPaxHeader,
  retained: Budget,
  metadataLimit: () => Error,
): PaxWarning[] =>
  pax.latin1.map((key) => {
    const value = pax.records.get(key)!;
    const charset = pax.binary
      ? "under hdrcharset=BINARY"
      : "without hdrcharset=BINARY";
    const prefix = `tar pax ${key} is not UTF-8 ${charset}; decoded as Latin-1; raw hex: `;
    const bytes = prefix.length + 2 * value.length + 1;
    retained.charge(bytes, metadataLimit);
    const hex = Buffer.from(value, "latin1").toString("hex");
    return { key, bytes, text: `${prefix}${hex}.` };
  });

const releasePaxWarnings = (
  warnings: readonly PaxWarning[],
  retained: Budget,
  limitations: string[],
  keepPath: string | undefined,
) => {
  for (const { key, text, bytes } of warnings) {
    if (key === keepPath) limitations.push(text);
    else retained.refund(bytes);
  }
};

const PAX_NUMBER_FIELDS = ["size", "uid", "gid", "mtime"] as const;
type PaxNumberField = (typeof PAX_NUMBER_FIELDS)[number];
type PaxNumbers = Partial<Record<PaxNumberField, bigint>>;
type ParsedPaxNumbers =
  | Readonly<PaxNumbers>
  | { readonly invalid: PaxNumberField };
const EMPTY_PAX_NUMBERS: Readonly<PaxNumbers> = {};

const parsePaxNumbers = (
  base: TarPaxRecords,
  records: TarPaxRecords | undefined,
): ParsedPaxNumbers => {
  let numbers: PaxNumbers | undefined;
  for (const key of PAX_NUMBER_FIELDS) {
    const value = paxValue(base, records, key);
    if (value === undefined) continue;
    const number = key === "mtime" ? paxSeconds(value) : decimal(value);
    if (number === undefined) return { invalid: key };
    (numbers ??= {})[key] = number;
  }
  return numbers ?? EMPTY_PAX_NUMBERS;
};

const applyPaxInPlace = (
  target: Map<string, string>,
  records: TarPaxRecords,
): number => {
  let sparseDelta = 0;
  for (const [key, value] of records) {
    if (sparsePaxDialect(key) !== undefined)
      sparseDelta += Number(value !== "") - Number(target.has(key));
    if (value === "") target.delete(key);
    else target.set(key, value);
  }
  return sparseDelta;
};

const hasSparsePax = (
  base: TarPaxRecords,
  globalSparseKeywords: number,
  records: TarPaxRecords | undefined,
): boolean => {
  let remaining = globalSparseKeywords;
  if (records !== undefined)
    for (const [key, value] of records) {
      if (sparsePaxDialect(key) === undefined) continue;
      if (value !== "") return true;
      if (base.has(key)) remaining--;
    }
  return remaining > 0;
};

const paxRecordBytes = (key: string, value: string): number =>
  Buffer.byteLength(key) + Buffer.byteLength(value) + PAX_ENTRY_OVERHEAD_BYTES;

const mergedPaxBytesDelta = (
  base: TarPaxRecords,
  records: TarPaxRecords,
): number => {
  let bytes = 0;
  for (const [key, value] of records) {
    const previous = base.get(key);
    if (value === "") {
      if (previous !== undefined) bytes -= paxRecordBytes(key, previous);
    } else if (previous === undefined) bytes += paxRecordBytes(key, value);
    else bytes += Buffer.byteLength(value) - Buffer.byteLength(previous);
  }
  return bytes;
};

const decimal = (value: string): bigint | undefined =>
  /^[0-9]+$/u.test(value) ? BigInt(value) : undefined;

const typeflagText = (typeflag: number): string =>
  typeflag === 0 ? "\u0000" : String.fromCharCode(typeflag);

const tarFormatFailure = (detail: string, offset: number): unknown =>
  artifactParseFailure(malformedInput("tar", detail, { offset }), undefined);

const tarTruncatedHeaderFailure = (
  detail: string,
  availableBytes: number,
): unknown =>
  artifactParseFailure(
    truncatedInput("tar", detail, {
      offset: 0,
      field: "header",
      extent: { availableBytes, requiredBytes: TAR_BLOCK_BYTES },
    }),
    undefined,
  );

const extendedHeaderLimit = (limits: TarReaderLimits, size: bigint): Error =>
  artifactReaderLimitFailure(
    "artifact_limits.tar.extended_header_bytes",
    limits.extended_header_bytes,
    "bytes",
    size,
    "memory",
  );

const retainedMetadataLimit = (limits: TarReaderLimits) => (): Error =>
  artifactReaderLimitFailure(
    "artifact_limits.tar.metadata_bytes",
    limits.metadata_bytes,
    "bytes",
    undefined,
    "memory",
  );

const OMITTED_TYPEFLAGS: ReadonlyMap<number, ArtifactTraversalOmissionKind> =
  new Map([
    [TAR_TYPEFLAGS.characterDevice, "character-device"],
    [TAR_TYPEFLAGS.blockDevice, "block-device"],
    [TAR_TYPEFLAGS.fifo, "fifo"],
  ]);

const countTrailingNonZero = async (
  stream: TarByteStream,
  signal: AbortSignal | undefined,
): Promise<number> => {
  let nonZero = 0;
  for (let chunks = 0; ; chunks++) {
    if (chunks % 64 === 63) await setImmediate();
    const chunk = await stream.read(SCAN_CHUNK_BYTES, signal);
    if (chunk.length === 0) return nonZero;
    nonZero += countNonZeroBytes(chunk);
  }
};

export const walkTar = async (
  stream: TarByteStream,
  signal: AbortSignal | undefined,
  limits: TarReaderLimits,
  observer?: TarWalkObserver,
): Promise<TarWalk> => {
  const members: TarMember[] = [];
  const omissions: { path: string; kind: ArtifactTraversalOmissionKind }[] = [];
  const limitations: string[] = [];
  let prefixedMembers = 0;
  let unreportedDumpLists = 0;
  const dialects = new Set<TarHeaderDialect>();
  let paxHeaders = 0;
  const retained = new Budget(limits.metadata_bytes);
  const metadataLimit = retainedMetadataLimit(limits);
  const global = new Map<string, string>();
  let inheritedNumbers: ParsedPaxNumbers | undefined;
  let globalSparseKeywords = 0;
  let chargedGlobalPax = 0;
  let local:
    | {
        readonly records: TarPaxRecords;
        readonly warnings: readonly PaxWarning[];
      }
    | undefined;
  let globalLinkIsLatin1 = false;
  let longName: Uint8Array | undefined;
  let longLink: Uint8Array | undefined;
  let endState: TarEndState | undefined;
  let endOffset = 0;
  let firstNonzeroPadding: number | undefined;
  const consumePadding = async (size: number): Promise<boolean> => {
    const length = tarPaddedSize(size) - size;
    if (length === 0) return true;
    if (firstNonzeroPadding !== undefined)
      return (await stream.skip(length, signal)) === length;
    const start = stream.position;
    const bytes = await stream.read(length, signal);
    const index = bytes.findIndex((byte) => byte !== 0);
    if (index !== -1) {
      firstNonzeroPadding = start + index;
      limitations.push(
        `The first nonzero byte in block padding is at tar stream offset ${String(firstNonzeroPadding)}. It is outside the declared data.`,
      );
    }
    return bytes.length === length;
  };
  let trailingNonZeroBytes = 0;
  const recordCarrierTail = (tail: TrailingCarrierBytes) => {
    if (tail.nonZeroBytes <= 0) return;
    trailingNonZeroBytes += tail.nonZeroBytes;
    limitations.push(
      `${String(tail.nonZeroBytes)} non-zero byte(s) follow the gzip stream at file offset ${String(tail.offset)}; they were not inventoried.`,
    );
  };
  const stop = (state: TarEndState, offset: number, detail?: string) => {
    endState = state;
    endOffset = offset;
    if (detail !== undefined) limitations.push(detail);
  };
  const stopMalformedMember = (offset: number, reason: string) =>
    stop(
      "malformed",
      offset,
      `Tar ${reason} at offset ${String(offset)}; members after it were not inventoried.`,
    );
  try {
    for (let index = 0; endState === undefined; index++) {
      if (index % 256 === 255) await setImmediate();
      assertArtifactReadActive(signal);
      const headerOffset = stream.position;
      const block = await stream.read(TAR_BLOCK_BYTES, signal);
      if (block.length === 0) {
        stop(
          "eof",
          headerOffset,
          `Tar stream ended at offset ${String(headerOffset)} without its end-of-archive marker; members after the last header may be missing.`,
        );
        recordCarrierTail(await stream.trailingCarrierNonZero(signal));
        break;
      }
      if (block.length < TAR_BLOCK_BYTES) {
        if (headerOffset === 0) {
          if (tarHeaderDialect(block) !== undefined)
            throw tarTruncatedHeaderFailure(
              `Tar header at offset 0 is cut off after ${String(block.length)} byte(s); the archive is truncated.`,
              block.length,
            );
          throw tarFormatFailure("first header block is incomplete", 0);
        }
        stop(
          "truncated",
          headerOffset,
          `Tar header at offset ${String(headerOffset)} is cut off after ${String(block.length)} byte(s); the archive is truncated.`,
        );
        break;
      }
      const parsed = parseTarHeaderBlock(block);
      if (parsed.state === "zero") {
        const secondBlock = await stream.read(TAR_BLOCK_BYTES, signal);
        const secondBlockNonZero = countNonZeroBytes(secondBlock);
        if (secondBlock.length < TAR_BLOCK_BYTES) {
          stop(
            "truncated",
            headerOffset,
            `Tar end-of-archive marker at offset ${String(headerOffset)} has only ${String(secondBlock.length)} byte(s) in its second zero block.`,
          );
        } else if (secondBlockNonZero > 0) {
          stop(
            "malformed",
            headerOffset,
            `Tar end-of-archive marker at offset ${String(headerOffset)} has a non-zero second block.`,
          );
        } else if (
          local !== undefined ||
          longName !== undefined ||
          longLink !== undefined
        ) {
          stopMalformedMember(
            headerOffset,
            "per-file extension has no following member",
          );
        } else {
          stop("end-marker", headerOffset);
        }
        const tarTrailing =
          secondBlockNonZero + (await countTrailingNonZero(stream, signal));
        if (tarTrailing > 0) {
          trailingNonZeroBytes += tarTrailing;
          limitations.push(
            `${String(tarTrailing)} non-zero byte(s) follow the tar end-of-archive marker at offset ${String(headerOffset)}; they were not inventoried.`,
          );
        }
        recordCarrierTail(await stream.trailingCarrierNonZero(signal));
        break;
      }
      if (parsed.state === "invalid") {
        if (headerOffset === 0)
          throw tarFormatFailure(`first ${parsed.reason}`, 0);
        stopMalformedMember(headerOffset, parsed.reason);
        break;
      }
      const header = parsed.header;
      dialects.add(header.dialect);
      const dumpDirectory =
        header.dialect === "gnu" &&
        header.typeflag === TAR_TYPEFLAGS.gnuDumpDirectory;
      const typeflag = dumpDirectory
        ? TAR_TYPEFLAGS.directory
        : canonicalTarTypeflag(header.typeflag);
      const extension =
        typeflag === TAR_TYPEFLAGS.paxLocal ||
        typeflag === TAR_TYPEFLAGS.paxGlobal ||
        typeflag === TAR_TYPEFLAGS.gnuLongName ||
        typeflag === TAR_TYPEFLAGS.gnuLongLink;
      const records = local?.records;
      const numbers = extension
        ? undefined
        : records === undefined
          ? (inheritedNumbers ??= parsePaxNumbers(global, undefined))
          : parsePaxNumbers(global, records);
      if (numbers !== undefined && "invalid" in numbers) {
        stop(
          "malformed",
          headerOffset,
          `Tar pax record ${numbers.invalid} is not a valid number for the member at offset ${String(headerOffset)}; members from it on were not inventoried.`,
        );
        break;
      }
      const declaredSize = numbers?.size ?? header.size;
      const size = safeNumber(declaredSize);
      if (size === null || tarPaddedSize(size) > Number.MAX_SAFE_INTEGER) {
        const detail = `member size ${String(declaredSize)} is not a safe byte count`;
        if (headerOffset === 0) throw tarFormatFailure(detail, 0);
        stopMalformedMember(headerOffset, detail);
        break;
      }
      const dataOffset = stream.position;
      if (extension) {
        if (
          (typeflag === TAR_TYPEFLAGS.paxLocal && local !== undefined) ||
          (typeflag === TAR_TYPEFLAGS.gnuLongName && longName !== undefined) ||
          (typeflag === TAR_TYPEFLAGS.gnuLongLink && longLink !== undefined)
        ) {
          stopMalformedMember(
            headerOffset,
            "per-file extension follows another of the same type before its member",
          );
          break;
        }
        if (declaredSize > BigInt(limits.extended_header_bytes))
          throw extendedHeaderLimit(limits, declaredSize);
        const data = await stream.read(size, signal);
        if (data.length < size || !(await consumePadding(size))) {
          stop(
            "truncated",
            headerOffset,
            `Tar extended header at offset ${String(headerOffset)} declares ${String(size)} byte(s) but the stream ends first; the archive is truncated.`,
          );
          break;
        }
        observer?.extension(block, data);
        if (
          typeflag === TAR_TYPEFLAGS.paxLocal ||
          typeflag === TAR_TYPEFLAGS.paxGlobal
        ) {
          paxHeaders++;
          const pax = parsePaxRecords(data);
          if ("reason" in pax) {
            stopMalformedMember(headerOffset, pax.reason);
            break;
          }
          const warnings = paxWarnings(pax, retained, metadataLimit);
          if (typeflag === TAR_TYPEFLAGS.paxGlobal) {
            const nextBytes = Math.max(
              0,
              chargedGlobalPax + mergedPaxBytesDelta(global, pax.records),
            );
            if (nextBytes > chargedGlobalPax)
              retained.charge(nextBytes - chargedGlobalPax, metadataLimit);
            else if (nextBytes < chargedGlobalPax)
              retained.refund(chargedGlobalPax - nextBytes);
            chargedGlobalPax = nextBytes;
            globalSparseKeywords += applyPaxInPlace(global, pax.records);
            inheritedNumbers = undefined;
            if (pax.records.has("linkpath"))
              globalLinkIsLatin1 = pax.latin1.includes("linkpath");
            limitations.push(...warnings.map(({ text }) => text));
          } else {
            local = { records: pax.records, warnings };
          }
        } else {
          const end = data.indexOf(0);
          const value = data.subarray(0, end === -1 ? data.length : end);
          if (typeflag === TAR_TYPEFLAGS.gnuLongName) longName = value;
          else longLink = value;
        }
        continue;
      }
      const warnings = local?.warnings;
      const memberLimitations = warnings?.map(({ text }) => text) ?? [];
      const storedName =
        paxValue(global, records, "path") ??
        decodeName(longName ?? header.name, "name", memberLimitations);
      const sparseName = paxValue(global, records, "GNU.sparse.name");
      const name = sparseName ?? storedName;
      const linkBytes = longLink ?? header.linkname;
      const paxLink = paxValue(global, records, "linkpath");
      const paxLinkIsLatin1 =
        local?.records.has("linkpath") === true
          ? local.warnings.some(({ key }) => key === "linkpath")
          : globalLinkIsLatin1;
      const linkName =
        paxLink ??
        (linkBytes.length === 0
          ? null
          : decodeName(linkBytes, "link name", memberLimitations));
      const sparse = hasSparsePax(global, globalSparseKeywords, records);
      local = undefined;
      longName = undefined;
      longLink = undefined;
      if (typeflag === TAR_TYPEFLAGS.gnuSparse && header.dialect === "gnu") {
        const extensions = await skipGnuSparseExtensions(block, stream, signal);
        if (extensions === "truncated") {
          stop(
            "truncated",
            headerOffset,
            `Tar GNU sparse member at offset ${String(headerOffset)} is cut off inside its sparse map; the archive is truncated.`,
          );
          break;
        }
      }
      const stored = tarStoredDataBytes(header.typeflag, storedName, size);
      const sourcePath = name;
      const path = withoutRedundantSegments(name);
      const role = memberRole(typeflag, name, path, sparse);
      observer?.entry(block, {
        name,
        isFile: "member" in role && role.member === "file",
        bodyBytes: stream.position - dataOffset + stored,
      });
      const skipped = await stream.skip(stored, signal);
      if (skipped < stored) {
        stop(
          "truncated",
          headerOffset,
          `Tar member ${JSON.stringify(name)} at offset ${String(headerOffset)} declares ${String(stored)} byte(s) but the stream ends after ${String(skipped)}; the archive is truncated and the member was not inventoried.`,
        );
        break;
      }
      if (
        dumpDirectory ||
        paxValue(global, records, "GNU.dumpdir") !== undefined
      )
        unreportedDumpLists += 1;
      const symlinkBytes =
        "member" in role && role.member === "symlink"
          ? paxLink === undefined
            ? Buffer.from(linkBytes)
            : Buffer.from(paxLink, paxLinkIsLatin1 ? "latin1" : "utf8")
          : undefined;
      const keepsMetadata = "member" in role && role.member !== "root";
      if (!keepsMetadata && warnings !== undefined) {
        const pathKey = sparseName === undefined ? "path" : "GNU.sparse.name";
        releasePaxWarnings(
          warnings,
          retained,
          limitations,
          "omit" in role ? pathKey : undefined,
        );
      }
      const paxUser = keepsMetadata
        ? paxValue(global, records, "uname")
        : undefined;
      const paxGroup = keepsMetadata
        ? paxValue(global, records, "gname")
        : undefined;
      if ("omit" in role || role.member !== "root")
        retained.charge(
          MEMBER_OVERHEAD_BYTES +
            Buffer.byteLength(path) +
            Buffer.byteLength(sourcePath) +
            2 * Buffer.byteLength(linkName ?? "") +
            2 * ((paxUser?.length ?? 0) + (paxGroup?.length ?? 0)) +
            4 * (symlinkBytes?.length ?? 0),
          metadataLimit,
        );
      if ("omit" in role)
        omissions.push({
          path: path.replace(/\/+$/u, "") || sourcePath,
          kind: role.omit,
        });
      else if (role.member !== "root") {
        if (path !== sourcePath) prefixedMembers += 1;
        members.push({
          kind: role.member,
          path,
          sourcePath,
          headerOffset,
          dataOffset,
          size: role.member === "file" ? stored : 0,
          typeflag: typeflagText(header.typeflag),
          mode: header.mode,
          uid: safeNumber(numbers?.uid ?? header.uid),
          gid: safeNumber(numbers?.gid ?? header.gid),
          mtime: safeNumber(numbers?.mtime ?? header.mtime),
          uname:
            paxUser ??
            (header.uname.length === 0
              ? null
              : decodeName(header.uname, "user name", memberLimitations)),
          gname:
            paxGroup ??
            (header.gname.length === 0
              ? null
              : decodeName(header.gname, "group name", memberLimitations)),
          linkName,
          ...(symlinkBytes === undefined
            ? {}
            : {
                linkTarget: {
                  text: isStrictUtf8(symlinkBytes) ? (linkName ?? "") : null,
                  hex: symlinkBytes.toString("hex"),
                },
              }),
          limitations: memberLimitations,
        });
      }
      if (!(await consumePadding(stored))) {
        stop(
          "truncated",
          stream.position,
          `Tar stream ends inside the block padding after member ${JSON.stringify(name)}; the archive is truncated.`,
        );
        break;
      }
    }
  } catch (cause: unknown) {
    if (!(cause instanceof TarStreamEnded)) throw cause;
    if (stream.position === 0) throw artifactParseFailure(cause, signal);
    endState = cause.kind;
    endOffset = stream.position;
    limitations.push(
      `${cause.message}; tar members after that point were not inventoried.`,
    );
    while (
      members.length > 0 &&
      members.at(-1)!.dataOffset + members.at(-1)!.size > stream.position
    )
      members.pop();
  }
  if (unreportedDumpLists > 0)
    limitations.push(
      `${String(unreportedDumpLists)} GNU incremental folder list(s) are not reported; any renames or files left out as unchanged that they record are not named.`,
    );
  return {
    members,
    omissions,
    dialects: [...dialects].sort(),
    paxHeaders,
    endState: endState ?? "eof",
    endOffset,
    firstNonzeroPadding,
    trailingNonZeroBytes,
    unreportedDumpLists,
    prefixedMembers,
    streamBytes: stream.position,
    limitations,
  };
};

const memberRole = (
  flag: number,
  name: string,
  path: string,
  sparse: boolean,
):
  | { readonly member: TarMember["kind"] | "root" }
  | { readonly omit: ArtifactTraversalOmissionKind } => {
  const directory = !sparse && isTarDirectoryHeader(flag, name);
  if (flag === TAR_TYPEFLAGS.gnuVolumeLabel) return { member: "root" };
  if (directory && (path === "" || path === ".")) return { member: "root" };
  if (sparse) return { omit: "unsupported" };
  if (directory) return { member: "directory" };
  if (flag === TAR_TYPEFLAGS.symlink) return { member: "symlink" };
  const omitted = OMITTED_TYPEFLAGS.get(flag);
  if (omitted !== undefined) return { omit: omitted };
  if ((TAR_TYPEFLAGS.regular as readonly number[]).includes(flag))
    return { member: "file" };
  return { omit: "unsupported" };
};
