import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

import { Budget } from "../../domain/budget.js";
import type {
  ArtifactLinkTarget,
  ArtifactTraversalOmissionKind,
} from "../../domain/artifactGraph.js";
import type { CpioReaderLimits } from "../../domain/artifactReaderLimits.js";
import {
  CPIO_TRAILER_NAME,
  cpioDataPadding,
  cpioDialect,
  cpioFileType,
  cpioHeaderBytes,
  cpioNamePadding,
  parseCpioHeader,
  type CpioDialect,
  type CpioHeader,
} from "../../domain/cpioFormat.js";
import { hasGzipMagic } from "../../domain/gzipMember.js";
import { malformedInput } from "../../domain/parseFailure.js";
import { isStrictUtf8 } from "../../domain/strictUtf8.js";
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  currentDirectoryPrefixLimitation,
  withoutCurrentDirectoryPrefix,
} from "../../resources/index.js";
import {
  CarrierStreamEnded,
  GzipCarrierStream,
  PlainCarrierStream,
  type CarrierByteStream,
} from "../CarrierByteStream.js";

/*
 * `artifact_limits.cpio.name_bytes` bounds one member name or symbolic link
 * target read into memory; real names are a path. `artifact_limits.cpio.
 * metadata_bytes` bounds retained member metadata: a fixed per-member charge
 * plus decoded path and link bytes, for archives of many tiny members.
 */
const MEMBER_OVERHEAD_BYTES = 512;
const SCAN_CHUNK_BYTES = 64 * 1024;
const CPIO_STREAM = "cpio";

/** Compression a segment of the carrier uses. */
export type CpioSegmentCompression = "none" | "gzip";

/**
 * How a segment ended. `trailer`: its last archive's `TRAILER!!!` member.
 * `eof`: the stream ended at a header boundary without one. `malformed` and
 * `truncated` stopped the walk.
 */
export type CpioEndState = "trailer" | "eof" | "malformed" | "truncated";

export interface CpioSegment {
  /** File offset of the segment's first byte. */
  readonly offset: number;
  readonly compression: CpioSegmentCompression;
  readonly dialects: readonly CpioDialect[];
  /** Archives (each ending in a trailer, or cut off) read in this segment. */
  readonly archives: number;
  readonly memberCount: number;
  /** Bytes of the segment's cpio stream examined; for gzip, decompressed. */
  readonly streamBytes: number;
  readonly endState: CpioEndState;
  /** Stream offset where the walk of this segment stopped. */
  readonly endOffset: number;
}

export interface CpioMember {
  readonly kind: "file" | "directory" | "symlink";
  readonly path: string;
  /** Declared name before a leading `./` is dropped. */
  readonly sourcePath: string;
  /** Index into the walk's segments. */
  readonly segment: number;
  readonly dialect: CpioDialect;
  /** Offsets in the segment's stream (decompressed for gzip). */
  readonly headerOffset: number;
  readonly dataOffset: number;
  readonly size: number;
  readonly inode: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly nlink: number;
  readonly mtime: number;
  readonly declaredChecksum: number | null;
  readonly computedChecksum: number | null;
  readonly linkTarget?: ArtifactLinkTarget;
  readonly limitations: readonly string[];
}

export interface CpioWalk {
  readonly segments: readonly CpioSegment[];
  readonly members: readonly CpioMember[];
  readonly omissions: readonly {
    readonly path: string;
    readonly kind: ArtifactTraversalOmissionKind;
  }[];
  readonly trailingNonZeroBytes: number;
  readonly checksumMismatches: number;
  /** True when every segment ended at a trailer and nothing unread follows. */
  readonly complete: boolean;
  readonly limitations: readonly string[];
}

/**
 * Bytes pulled from a stream that a later read must see first, so the walk
 * can look past a trailer before deciding what follows it.
 */
class Lookahead {
  #pending: Buffer = Buffer.alloc(0);
  #position = 0;

  constructor(readonly stream: CarrierByteStream) {}

  /** Offset in the stream of the next byte a read returns. */
  get position(): number {
    return this.#position;
  }

  async read(length: number, signal?: AbortSignal): Promise<Buffer> {
    const fromPending = this.#pending.subarray(0, length);
    this.#pending = this.#pending.subarray(fromPending.length);
    const rest =
      fromPending.length < length
        ? await this.stream.read(length - fromPending.length, signal)
        : Buffer.alloc(0);
    this.#position += fromPending.length + rest.length;
    return fromPending.length === 0
      ? rest
      : rest.length === 0
        ? Buffer.from(fromPending)
        : Buffer.concat([fromPending, rest]);
  }

  async skip(length: number, signal?: AbortSignal): Promise<number> {
    const fromPending = Math.min(length, this.#pending.length);
    this.#pending = this.#pending.subarray(fromPending);
    const rest =
      fromPending < length
        ? await this.stream.skip(length - fromPending, signal)
        : 0;
    this.#position += fromPending + rest;
    return fromPending + rest;
  }

  /** Return bytes so the next read sees them first. */
  unread(bytes: Buffer): void {
    this.#pending = Buffer.concat([bytes, this.#pending]);
    this.#position -= bytes.length;
  }
}

/** Decode a name: UTF-8 when valid, otherwise Latin-1 with its raw bytes noted. */
const decodeName = (
  bytes: Uint8Array,
  field: string,
  limitations: string[],
): string => {
  if (isStrictUtf8(bytes)) return Buffer.from(bytes).toString("utf8");
  limitations.push(
    `cpio ${field} is not UTF-8; decoded as Latin-1; raw hex: ${Buffer.from(bytes).toString("hex")}.`,
  );
  return Buffer.from(bytes).toString("latin1");
};

const cpioFormatFailure = (detail: string, offset: number): unknown =>
  artifactParseFailure(malformedInput("cpio", detail, { offset }), undefined);

const nameLimit = (limits: CpioReaderLimits, size: number): Error =>
  artifactReaderLimitFailure(
    "artifact_limits.cpio.name_bytes",
    limits.name_bytes,
    "bytes",
    size,
    "memory",
  );

const retainedMetadataLimit = (limits: CpioReaderLimits) => (): Error =>
  artifactReaderLimitFailure(
    "artifact_limits.cpio.metadata_bytes",
    limits.metadata_bytes,
    "bytes",
    undefined,
    "memory",
  );

const OMITTED_TYPES: ReadonlyMap<string, ArtifactTraversalOmissionKind> =
  new Map([
    ["character-device", "character-device"],
    ["block-device", "block-device"],
    ["fifo", "fifo"],
    ["socket", "socket"],
    ["unknown", "unsupported"],
  ]);

/** Compression magics a carrier segment may start with that REA does not decode. */
const UNREAD_COMPRESSION: readonly (readonly [string, Buffer])[] = [
  ["zstd", Buffer.from([0x28, 0xb5, 0x2f, 0xfd])],
  ["xz", Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])],
  ["lz4", Buffer.from([0x02, 0x21, 0x4c, 0x18])],
  ["bzip2", Buffer.from("BZh", "latin1")],
  ["lzma", Buffer.from([0x5d, 0x00, 0x00])],
  ["lzop", Buffer.from([0x89, 0x4c, 0x5a, 0x4f])],
];

/** Read the next bytes, past zero padding; null when only zeros remain. */
const nextNonZero = async (
  input: Lookahead,
  signal: AbortSignal | undefined,
): Promise<{ offset: number; bytes: Buffer } | null> => {
  for (let chunks = 0; ; chunks++) {
    if (chunks % 64 === 63) await setImmediate();
    assertArtifactReadActive(signal);
    const offset = input.position;
    const chunk = await input.read(SCAN_CHUNK_BYTES, signal);
    if (chunk.length === 0) return null;
    const first = chunk.findIndex((byte) => byte !== 0);
    if (first === -1) continue;
    const rest = chunk.subarray(first);
    input.unread(Buffer.from(rest));
    return { offset: offset + first, bytes: rest };
  }
};

/** Count the non-zero bytes from the current position to the end. */
const countNonZero = async (
  input: Lookahead,
  signal: AbortSignal | undefined,
): Promise<number> => {
  let nonZero = 0;
  for (let chunks = 0; ; chunks++) {
    if (chunks % 64 === 63) await setImmediate();
    assertArtifactReadActive(signal);
    const chunk = await input.read(SCAN_CHUNK_BYTES, signal);
    if (chunk.length === 0) return nonZero;
    for (const byte of chunk) if (byte !== 0) nonZero++;
  }
};

/** Sum of data bytes as the crc dialect defines it: unsigned, modulo 2^32. */
const checksumData = async (
  input: Lookahead,
  size: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly read: number; readonly sum: number }> => {
  let sum = 0;
  let read = 0;
  for (let chunks = 0; read < size; chunks++) {
    if (chunks % 64 === 63) await setImmediate();
    assertArtifactReadActive(signal);
    const chunk = await input.read(
      Math.min(SCAN_CHUNK_BYTES, size - read),
      signal,
    );
    if (chunk.length === 0) break;
    for (const byte of chunk) sum = (sum + byte) >>> 0;
    read += chunk.length;
  }
  return { read, sum };
};

interface SegmentResult {
  readonly segment: CpioSegment;
  /** What follows the segment in its own stream when the walk could go on. */
  readonly next:
    | { readonly kind: "end" }
    | { readonly kind: "carrier"; readonly offset: number };
}

/**
 * Walk cpio archives from the start of a carrier file. Archives may follow
 * one another, separated by zero padding, in one stream or in further
 * carrier segments of their own, as Linux initramfs images concatenate an
 * uncompressed early-microcode archive and a compressed root archive. Member
 * data is skipped, except symbolic link targets and, for the crc dialect, the
 * bytes the declared checksum covers. A header that fails after the first
 * one stops the walk with the members read so far and an explicit end state.
 */
export const walkCpio = async (
  handle: Pick<FileHandle, "read">,
  size: number,
  charge: (bytes: number) => void,
  signal: AbortSignal | undefined,
  limits: CpioReaderLimits,
): Promise<CpioWalk> => {
  const segments: CpioSegment[] = [];
  const members: CpioMember[] = [];
  const omissions: { path: string; kind: ArtifactTraversalOmissionKind }[] = [];
  const limitations: string[] = [];
  const retained = new Budget(limits.metadata_bytes);
  const metadataLimit = retainedMetadataLimit(limits);
  const state = {
    prefixedMembers: 0,
    trailingNonZeroBytes: 0,
    checksumMismatches: 0,
    complete: true,
  };
  /** Zero-size newc/crc links, resolved once their inode's data member is known. */
  const pendingLinks = new Map<string, { path: string }[]>();
  const linkedInodes = new Set<string>();

  let carrierOffset = 0;
  let compression: CpioSegmentCompression = hasGzipMagic(
    await peekCarrier(handle, size, 0, 3, signal),
  )
    ? "gzip"
    : "none";
  for (;;) {
    const stream: CarrierByteStream =
      compression === "gzip"
        ? new GzipCarrierStream(handle, size, charge, {
            format: CPIO_STREAM,
            start: carrierOffset,
          })
        : new PlainCarrierStream(handle, size, {
            format: CPIO_STREAM,
            start: carrierOffset,
          });
    let result: SegmentResult;
    try {
      result = await walkSegment(
        new Lookahead(stream),
        {
          index: segments.length,
          offset: carrierOffset,
          compression,
        },
        {
          members,
          omissions,
          limitations,
          retained,
          metadataLimit,
          limits,
          state,
          pendingLinks,
          linkedInodes,
        },
        signal,
      );
    } finally {
      stream.close();
    }
    segments.push(result.segment);
    if (result.segment.endState !== "trailer") {
      state.complete = false;
      break;
    }
    const nextOffset =
      result.next.kind === "carrier"
        ? result.next.offset
        : compression === "gzip"
          ? (stream as GzipCarrierStream).carrierEnd
          : undefined;
    if (nextOffset === undefined || nextOffset >= size) break;
    // What follows the segment in the carrier: more zero padding, another
    // archive (stored or gzip), a compression REA does not decode, or data.
    const carrier = new Lookahead(
      new PlainCarrierStream(handle, size, {
        format: CPIO_STREAM,
        start: nextOffset,
      }),
    );
    const found = await nextNonZero(carrier, signal);
    if (found === null) break;
    const fileOffset = nextOffset + found.offset;
    if (hasGzipMagic(found.bytes)) {
      carrierOffset = fileOffset;
      compression = "gzip";
      continue;
    }
    if (cpioDialect(found.bytes) !== undefined) {
      carrierOffset = fileOffset;
      compression = "none";
      continue;
    }
    const unread = UNREAD_COMPRESSION.find(([, magic]) =>
      found.bytes.subarray(0, magic.length).equals(magic),
    );
    state.complete = false;
    if (unread !== undefined) {
      limitations.push(
        `A ${unread[0]}-compressed segment starts at file offset ${String(fileOffset)}; REA does not decompress ${unread[0]}, so its archive was not inventoried.`,
      );
      break;
    }
    const trailing = await countNonZero(carrier, signal);
    state.trailingNonZeroBytes += trailing;
    limitations.push(
      `${String(trailing)} non-zero byte(s) from file offset ${String(fileOffset)} follow the last cpio trailer and are not a cpio archive; they were not inventoried.`,
    );
    break;
  }

  // A newc or crc hard link stores its data once, with one of its names (GNU
  // cpio writes it with the last). The others are links to that member.
  for (const [inode, links] of pendingLinks) {
    if (!linkedInodes.has(inode)) continue;
    for (const link of links) {
      const index = members.findIndex(
        (member) =>
          member.path === link.path &&
          member.kind === "file" &&
          member.size === 0,
      );
      if (index === -1) continue;
      members.splice(index, 1);
      omissions.push({ path: link.path, kind: "unsupported" });
    }
  }
  if (state.prefixedMembers > 0)
    limitations.push(
      currentDirectoryPrefixLimitation("cpio", state.prefixedMembers),
    );
  // Count members per segment once links have become omissions.
  const counts = new Map<number, number>();
  for (const member of members)
    counts.set(member.segment, (counts.get(member.segment) ?? 0) + 1);
  return {
    segments: segments.map((segment, index) => ({
      ...segment,
      memberCount: counts.get(index) ?? 0,
    })),
    members,
    omissions,
    trailingNonZeroBytes: state.trailingNonZeroBytes,
    checksumMismatches: state.checksumMismatches,
    complete: state.complete && state.trailingNonZeroBytes === 0,
    limitations,
  };
};

const peekCarrier = async (
  handle: Pick<FileHandle, "read">,
  size: number,
  offset: number,
  length: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> =>
  new PlainCarrierStream(handle, size, {
    format: CPIO_STREAM,
    start: offset,
  }).read(length, signal);

interface WalkContext {
  readonly members: CpioMember[];
  readonly omissions: { path: string; kind: ArtifactTraversalOmissionKind }[];
  readonly limitations: string[];
  readonly retained: Budget;
  readonly metadataLimit: () => Error;
  readonly limits: CpioReaderLimits;
  readonly state: {
    prefixedMembers: number;
    trailingNonZeroBytes: number;
    checksumMismatches: number;
    complete: boolean;
  };
  readonly pendingLinks: Map<string, { path: string }[]>;
  readonly linkedInodes: Set<string>;
}

/** Walk the archives of one carrier segment. */
const walkSegment = async (
  input: Lookahead,
  at: {
    readonly index: number;
    readonly offset: number;
    readonly compression: CpioSegmentCompression;
  },
  context: WalkContext,
  signal: AbortSignal | undefined,
): Promise<SegmentResult> => {
  const dialects = new Set<CpioDialect>();
  let archives = 0;
  let endState: CpioEndState | undefined;
  let endOffset = 0;
  let next: SegmentResult["next"] = { kind: "end" };
  const where = (offset: number) =>
    at.compression === "gzip"
      ? `offset ${String(offset)} of the gzip segment at file offset ${String(at.offset)}`
      : `file offset ${String(at.offset + offset)}`;
  const stop = (state: CpioEndState, offset: number, detail?: string) => {
    endState = state;
    endOffset = offset;
    if (detail !== undefined) context.limitations.push(detail);
  };
  const first = at.index === 0;
  try {
    for (let index = 0; endState === undefined; index++) {
      if (index % 256 === 255) await setImmediate();
      assertArtifactReadActive(signal);
      const headerOffset = input.position;
      const magic = await input.read(6, signal);
      if (magic.length === 0) {
        stop(
          "eof",
          headerOffset,
          `cpio stream ended at ${where(headerOffset)} without a ${CPIO_TRAILER_NAME} member; members after the last header may be missing.`,
        );
        break;
      }
      const dialect = cpioDialect(magic);
      if (dialect === undefined) {
        if (first && headerOffset === 0)
          throw cpioFormatFailure("first header has no cpio magic", 0);
        stop(
          "malformed",
          headerOffset,
          `cpio header at ${where(headerOffset)} has no cpio magic; members after it were not inventoried.`,
        );
        break;
      }
      const rest = await input.read(cpioHeaderBytes(dialect) - 6, signal);
      const block = Buffer.concat([magic, rest]);
      if (block.length < cpioHeaderBytes(dialect)) {
        if (first && headerOffset === 0)
          throw cpioFormatFailure("first header is incomplete", 0);
        stop(
          "truncated",
          headerOffset,
          `cpio header at ${where(headerOffset)} is cut off after ${String(block.length)} byte(s); the archive is truncated.`,
        );
        break;
      }
      const parsed = parseCpioHeader(block);
      if (parsed.state === "invalid") {
        if (first && headerOffset === 0)
          throw cpioFormatFailure(`first ${parsed.reason}`, 0);
        stop(
          "malformed",
          headerOffset,
          `cpio ${parsed.reason} at ${where(headerOffset)}; members after it were not inventoried.`,
        );
        break;
      }
      const header = parsed.header;
      dialects.add(dialect);
      if (header.nameSize > context.limits.name_bytes)
        throw nameLimit(context.limits, header.nameSize);
      const nameField = await input.read(header.nameSize, signal);
      const namePadding = cpioNamePadding(dialect, header.nameSize);
      const paddingRead = await input.skip(namePadding, signal);
      if (nameField.length < header.nameSize || paddingRead < namePadding) {
        stop(
          "truncated",
          headerOffset,
          `cpio member name at ${where(headerOffset)} is cut off; the archive is truncated.`,
        );
        break;
      }
      if (nameField[nameField.length - 1] !== 0) {
        if (first && headerOffset === 0)
          throw cpioFormatFailure("first member name is not NUL-terminated", 0);
        stop(
          "malformed",
          headerOffset,
          `cpio member name at ${where(headerOffset)} is not NUL-terminated; members after it were not inventoried.`,
        );
        break;
      }
      const nameBytes = nameField.subarray(0, nameField.length - 1);
      const dataOffset = input.position;
      const memberLimitations: string[] = [];
      const name = decodeName(nameBytes, "name", memberLimitations);
      if (name === CPIO_TRAILER_NAME) {
        archives++;
        // The trailer's own data, if any, is skipped like any member's.
        const skipped = await input.skip(
          header.fileSize + cpioDataPadding(dialect, header.fileSize),
          signal,
        );
        if (skipped < header.fileSize) {
          stop(
            "truncated",
            headerOffset,
            `cpio trailer at ${where(headerOffset)} declares data past the end of the stream.`,
          );
          break;
        }
        // Another archive may follow after zero padding, in this stream or as
        // a carrier segment of its own.
        const found = await nextNonZero(input, signal);
        if (found === null) {
          stop("trailer", headerOffset);
          break;
        }
        if (cpioDialect(found.bytes) !== undefined) continue;
        stop("trailer", headerOffset);
        if (at.compression === "none") {
          // Not cpio: the carrier decides whether it is another segment.
          next = { kind: "carrier", offset: at.offset + found.offset };
        } else {
          const trailing = await countNonZero(input, signal);
          context.state.trailingNonZeroBytes += trailing;
          context.limitations.push(
            `${String(trailing)} non-zero byte(s) follow the last cpio trailer inside the gzip segment at file offset ${String(at.offset)}; they were not inventoried.`,
          );
        }
        break;
      }
      const type = cpioFileType(header.mode);
      const size = header.fileSize;
      let linkTarget: Buffer | undefined;
      let computedChecksum: number | null = null;
      if (type === "symlink") {
        if (size > context.limits.name_bytes)
          throw nameLimit(context.limits, size);
        // The crc checksum covers regular-file data only: GNU cpio and
        // libarchive write 0 for a symbolic link, so its target is not summed.
        linkTarget = await input.read(size, signal);
        if (linkTarget.length < size) {
          stop(
            "truncated",
            headerOffset,
            `cpio symbolic link ${JSON.stringify(name)} at ${where(headerOffset)} is cut off; the archive is truncated.`,
          );
          break;
        }
      } else if (dialect === "crc" && type === "file") {
        const summed = await checksumData(input, size, signal);
        computedChecksum = summed.sum;
        if (summed.read < size) {
          stop(
            "truncated",
            headerOffset,
            `cpio member ${JSON.stringify(name)} at ${where(headerOffset)} declares ${String(size)} byte(s) but the stream ends after ${String(summed.read)}; the archive is truncated and the member was not inventoried.`,
          );
          break;
        }
      } else {
        const skipped = await input.skip(size, signal);
        if (skipped < size) {
          stop(
            "truncated",
            headerOffset,
            `cpio member ${JSON.stringify(name)} at ${where(headerOffset)} declares ${String(size)} byte(s) but the stream ends after ${String(skipped)}; the archive is truncated and the member was not inventoried.`,
          );
          break;
        }
      }
      const padding = cpioDataPadding(dialect, size);
      if ((await input.skip(padding, signal)) < padding) {
        // The member's bytes are complete; only its alignment padding is missing.
        stop(
          "truncated",
          input.position,
          `cpio stream ends inside the padding after member ${JSON.stringify(name)}; the archive is truncated.`,
        );
      }
      if (
        computedChecksum !== null &&
        header.checksum !== null &&
        computedChecksum !== header.checksum
      ) {
        context.state.checksumMismatches++;
        memberLimitations.push(
          `cpio crc checksum ${String(header.checksum)} declared for ${JSON.stringify(name)} does not match the data's sum ${String(computedChecksum)}.`,
        );
      }
      recordMember(context, {
        header,
        name,
        type,
        linkTarget,
        computedChecksum,
        segment: at.index,
        headerOffset,
        dataOffset,
        limitations: memberLimitations,
      });
    }
  } catch (cause: unknown) {
    if (!(cause instanceof CarrierStreamEnded)) throw cause;
    // Nothing of the archive was read: the carrier's failure is the file's.
    if (first && input.position === 0)
      throw artifactParseFailure(cause, signal);
    endState = cause.kind;
    endOffset = input.position;
    context.limitations.push(
      `${cause.message}; cpio members after that point were not inventoried.`,
    );
    // A member whose data the stream did not finish is not usable.
    const members = context.members;
    while (
      members.length > 0 &&
      members.at(-1)!.segment === at.index &&
      members.at(-1)!.dataOffset + members.at(-1)!.size > input.position
    ) {
      members.pop();
    }
  }
  return {
    segment: {
      offset: at.offset,
      compression: at.compression,
      dialects: [...dialects].sort(),
      archives,
      // Counted from the final member list once links are resolved.
      memberCount: 0,
      streamBytes: input.position,
      endState: endState ?? "eof",
      endOffset,
    },
    next,
  };
};

/** Add one decoded header as a member, an omission, or nothing (the root). */
const recordMember = (
  context: WalkContext,
  member: {
    readonly header: CpioHeader;
    readonly name: string;
    readonly type: ReturnType<typeof cpioFileType>;
    readonly linkTarget: Buffer | undefined;
    readonly computedChecksum: number | null;
    readonly segment: number;
    readonly headerOffset: number;
    readonly dataOffset: number;
    readonly limitations: string[];
  },
): void => {
  const { header, name, type } = member;
  const sourcePath = name;
  const path = withoutCurrentDirectoryPrefix(name);
  // The archive's own `.` directory carries no occurrence.
  if (type === "directory" && /^(?:\.\/?)?$/u.test(name)) return;
  context.retained.charge(
    MEMBER_OVERHEAD_BYTES +
      2 * Buffer.byteLength(path) +
      // Each target byte becomes retained text and two UTF-16 hex digits.
      6 * (member.linkTarget?.length ?? 0),
    context.metadataLimit,
  );
  const omitted = OMITTED_TYPES.get(type);
  if (omitted !== undefined) {
    context.omissions.push({ path: path.replace(/\/+$/u, ""), kind: omitted });
    return;
  }
  const kind = type as CpioMember["kind"];
  if (path !== sourcePath) context.state.prefixedMembers++;
  // newc and crc store a hard-linked file's data with one of its names only.
  if (kind === "file" && header.dialect !== "odc" && header.nlink > 1) {
    const inode = `${String(member.segment)}:${String(header.devMajor)}:${String(header.devMinor)}:${String(header.inode)}`;
    if (header.fileSize === 0) {
      const links = context.pendingLinks.get(inode) ?? [];
      links.push({ path });
      context.pendingLinks.set(inode, links);
    } else context.linkedInodes.add(inode);
  }
  const linkText =
    member.linkTarget === undefined
      ? undefined
      : isStrictUtf8(member.linkTarget)
        ? member.linkTarget.toString("utf8")
        : null;
  if (member.linkTarget !== undefined && linkText === null)
    member.limitations.push(
      `cpio symbolic link target of ${JSON.stringify(name)} is not UTF-8; raw hex: ${member.linkTarget.toString("hex")}.`,
    );
  context.members.push({
    kind,
    path,
    sourcePath,
    segment: member.segment,
    dialect: header.dialect,
    headerOffset: member.headerOffset,
    dataOffset: member.dataOffset,
    size: kind === "file" ? header.fileSize : 0,
    inode: header.inode,
    mode: header.mode & 0o7777,
    uid: header.uid,
    gid: header.gid,
    nlink: header.nlink,
    mtime: header.mtime,
    declaredChecksum: header.checksum,
    computedChecksum: member.computedChecksum,
    ...(member.linkTarget === undefined
      ? {}
      : {
          linkTarget: {
            text: linkText ?? null,
            hex: member.linkTarget.toString("hex"),
          },
        }),
    limitations: member.limitations,
  });
};
