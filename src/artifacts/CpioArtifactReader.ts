import {
  DEFAULT_CPIO_READER_LIMITS,
  type CpioReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { ArtifactTraversalOmissionKind } from "../domain/artifactGraph.js";
import { Budget } from "../domain/budget.js";
import {
  CPIO_NEWC_HEADER_BYTES,
  CPIO_TRAILER_NAME,
  cpioAligned,
  cpioFileType,
  hasCpioNewcHeader,
  readCpioNewcHeader,
  type CpioFileType,
  type CpioNewcHeader,
  type CpioVariant,
} from "../domain/cpioFormat.js";
import type {
  CpioEntryMetadata,
  CpioMetadata,
} from "../domain/formatMetadata/cpioMetadata.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { observedSymlinkTarget } from "../domain/symlinkTarget.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  redundantSegmentsLimitation,
  malformedArtifact,
  normalizeArtifactPath,
  withoutRedundantSegments,
  type ArtifactEntry,
  type ArtifactTraversalOmission,
} from "../resources/index.js";
import {
  createBoundedArtifactRead,
  createExactArtifactRead,
} from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const RECORD_OVERHEAD_BYTES = 512;
const LINK_BODY_OVERHEAD_BYTES = 256;
const NAME_DECODE_COST_PER_BYTE = 3;
const PADDING_SCAN_BYTES = 64 * 1024;

const OMITTED_FILE_TYPES: ReadonlyMap<
  CpioFileType,
  ArtifactTraversalOmissionKind
> = new Map([
  ["character-device", "character-device"],
  ["block-device", "block-device"],
  ["fifo", "fifo"],
  ["socket", "socket"],
  ["unknown", "unsupported"],
]);

const logicalMemberPath = (name: string): string | null | undefined => {
  if (name.length === 0) return null;
  const relative = withoutRedundantSegments(name.replace(/^\/+/u, ""));
  if (/^(?:\.\/?|\/*)$/u.test(relative)) return undefined;
  try {
    return normalizeArtifactPath(relative);
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

const entryMetadata = (
  header: CpioNewcHeader,
  fields: {
    readonly archiveIndex: number;
    readonly headerOffset: number;
    readonly dataOffset: number;
    readonly sourcePath: string;
    readonly fileType: CpioFileType;
  },
): CpioEntryMetadata => ({
  kind: "cpio-entry",
  archive_index: fields.archiveIndex,
  header_offset: fields.headerOffset,
  data_offset: fields.dataOffset,
  source_path: fields.sourcePath,
  file_type: fields.fileType,
  mode: header.mode & 0o7777,
  uid: header.uid,
  gid: header.gid,
  nlink: header.nlink,
  mtime: header.mtime,
  ino: header.ino,
  dev_major: header.devmajor,
  dev_minor: header.devminor,
  rdev_major: header.rdevmajor,
  rdev_minor: header.rdevminor,
  file_size: header.filesize,
  check: header.check,
});

interface HardLinkGroup {
  readonly aliases: number[];
  readonly bodies: { readonly offset: number; readonly size: number }[];
}

type CpioName =
  | { readonly kind: "name"; readonly bytes: Buffer }
  | { readonly kind: "padding" | "unterminated" | "long" };

const withoutContents = (entry: ArtifactEntry): ArtifactEntry => ({
  ...entry,
  kind: "metadata",
  declaredSize: null,
  byteOffset: null,
  executable: null,
});

export class CpioArtifactReader extends PositionalArtifactReader<
  CpioMetadata,
  ArtifactEntry
> {
  override readonly format = "cpio" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: CpioReaderLimits = DEFAULT_CPIO_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    super(path, "cpio archive", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<CpioMetadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const readPrefix = createBoundedArtifactRead(
      this.format,
      handle,
      fileSize,
      signal,
    );
    if (!hasCpioNewcHeader(await readPrefix(0, CPIO_NEWC_HEADER_BYTES)))
      throw malformedArtifact(this.format, "Invalid cpio newc signature");
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);

    const entries: ArtifactEntry[] = [];
    const omissions: ArtifactTraversalOmission[] = [];
    const limitations: string[] = [];
    const variants = new Set<CpioVariant>();
    const retained = new Budget(this.limits.metadata_bytes);
    const expanded = new Budget(
      this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize),
    );
    let terminalFailure: ArtifactReaderFailure | undefined;
    let endState = "eof" as CpioMetadata["end_state"];
    let offset = 0;
    let endOffset = 0;
    let archiveIndex = 0;
    let records = 0;
    let unsafeNames = 0;
    let directoryBodies = 0;
    let absoluteNames = 0;
    let redundantNames = 0;
    let ambiguousLinkGroups = 0;
    let unresolvedLinkGroups = 0;
    let hardLinks = new Map<string, HardLinkGroup>();

    const stop = (
      state: "malformed" | "truncated",
      detail: string,
      at: number,
    ) => {
      endState = state;
      endOffset = at;
      limitations.push(`${detail} at byte ${String(at)}.`);
    };
    const limit = (
      field: keyof CpioReaderLimits,
      required: number | undefined,
      at: number,
    ) => {
      endState = "limit";
      endOffset = at;
      terminalFailure = artifactReaderLimitFailure(
        `artifact_limits.cpio.${field}`,
        this.limits[field],
        "bytes",
        required,
        field === "metadata_bytes" ? "memory" : undefined,
      );
      limitations.push(terminalFailure.message);
    };
    const expansionLimit = (
      required: number,
      at: number,
      totalKnown: boolean,
    ) => {
      endState = "limit";
      endOffset = at;
      terminalFailure = artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expanded.maximum,
        "bytes",
        totalKnown ? required : { lowerBound: required },
        "capacity",
      );
      limitations.push(terminalFailure.message);
    };

    const zeroFilled = async (from: number, to: number): Promise<boolean> => {
      for (let position = from; position < to;) {
        this.assertOpen(signal);
        const chunk = await read(
          position,
          Math.min(PADDING_SCAN_BYTES, to - position),
        );
        if (chunk.some((byte) => byte !== 0)) return false;
        position += chunk.length;
      }
      return true;
    };

    let firstNonzeroPadding: number | undefined;
    const checkPadding = async (from: number, to: number): Promise<void> => {
      if (firstNonzeroPadding !== undefined || to <= from) return;
      const index = (await read(from, to - from)).findIndex(
        (byte) => byte !== 0,
      );
      if (index !== -1) firstNonzeroPadding = from + index;
    };

    const readName = async (
      nameOffset: number,
      namesize: number,
      allowance: number,
    ): Promise<CpioName> => {
      const head = await read(
        nameOffset,
        Math.min(namesize, Math.max(allowance, CPIO_TRAILER_NAME.length) + 1),
      );
      const end = head.indexOf(0);
      if (end === -1)
        return { kind: namesize > head.length ? "long" : "unterminated" };
      if ((await read(nameOffset + namesize - 1, 1))[0] !== 0)
        return { kind: "unterminated" };
      const padded =
        head.subarray(end + 1).every((byte) => byte === 0) &&
        (await zeroFilled(nameOffset + head.length, nameOffset + namesize));
      return padded
        ? { kind: "name", bytes: head.subarray(0, end) }
        : { kind: "padding" };
    };

    const resolveHardLinks = (
      complete: boolean,
      at: number,
      totalKnown: boolean,
    ): boolean => {
      let admitted = true;
      let pending = 0;
      for (const { aliases, bodies } of hardLinks.values())
        if (bodies.length === 1) pending += aliases.length * bodies[0]!.size;
      for (const { aliases, bodies } of hardLinks.values()) {
        if (bodies.length > 1) ambiguousLinkGroups += 1;
        if (aliases.length === 0) continue;
        if (bodies.length === 0 && complete) continue;
        const body = bodies.length === 1 ? bodies[0] : undefined;
        if (bodies.length === 0) unresolvedLinkGroups += 1;
        for (const index of aliases) {
          const entry = entries[index]!;
          if (body !== undefined && admitted) {
            if (expanded.tryCharge(body.size)) {
              pending -= body.size;
              const metadata = entry.formatMetadata as CpioEntryMetadata;
              entries[index] = {
                ...entry,
                declaredSize: body.size,
                byteOffset: body.offset,
                formatMetadata: { ...metadata, link_data_offset: body.offset },
              };
              continue;
            }
            admitted = false;
            if (terminalFailure === undefined)
              expansionLimit(expanded.used + pending, at, totalKnown);
          }
          entries[index] = withoutContents(entry);
        }
      }
      hardLinks = new Map();
      return admitted;
    };

    const afterTrailer = async (
      from: number,
    ): Promise<
      | { readonly kind: "archive" | "trailing-data"; readonly offset: number }
      | { readonly kind: "end" }
    > => {
      let position = from;
      while (position < fileSize) {
        this.assertOpen(signal);
        const chunk = await readPrefix(
          position,
          Math.min(PADDING_SCAN_BYTES, fileSize - position),
        );
        const nonZero = chunk.findIndex((byte) => byte !== 0);
        if (nonZero === -1) {
          position += chunk.length;
          continue;
        }
        position += nonZero;
        if (
          position % 4 === 0 &&
          hasCpioNewcHeader(await readPrefix(position, CPIO_NEWC_HEADER_BYTES))
        )
          return { kind: "archive", offset: position };
        return { kind: "trailing-data", offset: position };
      }
      return { kind: "end" };
    };

    while (offset < fileSize) {
      this.assertOpen(signal);
      const headerOffset = offset;
      const bytes = await readPrefix(headerOffset, CPIO_NEWC_HEADER_BYTES);
      if (bytes.length < CPIO_NEWC_HEADER_BYTES) {
        stop("truncated", "Truncated cpio header", headerOffset);
        break;
      }
      const parsed = readCpioNewcHeader(bytes);
      if (!parsed.ok) {
        stop(
          "malformed",
          parsed.error === "magic"
            ? "Invalid cpio header magic"
            : `Invalid cpio ${parsed.error} field`,
          headerOffset,
        );
        break;
      }
      const header = parsed.value;
      variants.add(header.variant);
      records += 1;
      if (header.namesize === 0) {
        stop("malformed", "Empty cpio member name", headerOffset);
        break;
      }
      const nameOffset = headerOffset + CPIO_NEWC_HEADER_BYTES;
      const dataOffset = cpioAligned(nameOffset + header.namesize);
      const dataEnd = dataOffset + header.filesize;
      if (dataEnd > fileSize) {
        stop("truncated", "Truncated cpio member", headerOffset);
        break;
      }
      const nameAllowance = Math.min(
        this.limits.path_bytes,
        Math.floor(retained.remaining / NAME_DECODE_COST_PER_BYTE),
      );
      const name = await readName(nameOffset, header.namesize, nameAllowance);
      if (name.kind === "unterminated") {
        stop("malformed", "Unterminated cpio member name", headerOffset);
        break;
      }
      if (name.kind === "long") {
        limit(
          nameAllowance < this.limits.path_bytes
            ? "metadata_bytes"
            : "path_bytes",
          undefined,
          headerOffset,
        );
        break;
      }
      const next = Math.min(cpioAligned(dataEnd), fileSize);
      await checkPadding(nameOffset + header.namesize, dataOffset);
      await checkPadding(dataEnd, next);

      if (
        name.kind === "name" &&
        name.bytes.equals(Buffer.from(CPIO_TRAILER_NAME, "latin1"))
      ) {
        if (header.filesize !== 0) {
          stop("malformed", "cpio trailer declares file bytes", headerOffset);
          break;
        }
        const following = await afterTrailer(next);
        if (!resolveHardLinks(true, headerOffset, following.kind !== "archive"))
          break;
        endOffset = next;
        if (following.kind === "archive") {
          archiveIndex += 1;
          offset = following.offset;
          continue;
        }
        if (following.kind === "trailing-data") {
          endState = "trailing-data";
          endOffset = following.offset;
          limitations.push(
            `Bytes after the cpio trailer at byte ${String(following.offset)} are not a newc archive and were not read; a Linux initramfs image may continue with a compressed archive here.`,
          );
        } else endState = "trailer";
        offset = fileSize;
        break;
      }

      if (name.kind === "name" && name.bytes.length > this.limits.path_bytes) {
        limit("path_bytes", name.bytes.length, headerOffset);
        break;
      }
      const fileType = cpioFileType(header.mode);
      if (fileType === "directory" && header.filesize > 0) directoryBodies += 1;
      const linkKey =
        fileType === "file" && header.nlink > 1
          ? `${String(header.devmajor)}:${String(header.devminor)}:${String(header.ino)}`
          : undefined;
      if (linkKey !== undefined && header.filesize > 0) {
        if (!retained.tryCharge(LINK_BODY_OVERHEAD_BYTES)) {
          limit(
            "metadata_bytes",
            retained.used + LINK_BODY_OVERHEAD_BYTES,
            headerOffset,
          );
          break;
        }
        const group = hardLinks.get(linkKey) ?? { aliases: [], bodies: [] };
        group.bodies.push({ offset: dataOffset, size: header.filesize });
        hardLinks.set(linkKey, group);
      }
      const sourcePath =
        name.kind === "name" ? decodeUtf8PreservingBomOrNull(name.bytes) : null;
      const path = sourcePath === null ? null : logicalMemberPath(sourcePath);
      if (path === null || sourcePath === null) {
        unsafeNames += 1;
        offset = next;
        endOffset = next;
        continue;
      }
      if (path === undefined) {
        if (fileType !== "directory") unsafeNames += 1;
        offset = next;
        endOffset = next;
        continue;
      }
      if (sourcePath.startsWith("/")) absoluteNames += 1;
      const relativeName = sourcePath.replace(/^\/+/u, "");
      if (withoutRedundantSegments(relativeName) !== relativeName)
        redundantNames += 1;

      const symlink = fileType === "symlink";
      if (symlink && header.filesize > this.limits.path_bytes) {
        limit("path_bytes", header.filesize, headerOffset);
        break;
      }
      const retainedBytes =
        RECORD_OVERHEAD_BYTES +
        2 * (Buffer.byteLength(sourcePath) + Buffer.byteLength(path)) +
        (symlink ? 6 * header.filesize : 0);
      if (!retained.tryCharge(retainedBytes)) {
        limit("metadata_bytes", retained.used + retainedBytes, headerOffset);
        break;
      }

      const omitted = OMITTED_FILE_TYPES.get(fileType);
      if (omitted !== undefined) {
        omissions.push({ path, kind: omitted });
      } else {
        const metadata = entryMetadata(header, {
          archiveIndex,
          headerOffset,
          dataOffset,
          sourcePath,
          fileType,
        });
        const base = {
          path,
          ...(path === sourcePath ? {} : { sourcePath }),
          compressedSize: null,
          encrypted: false,
          declaredIntegrity: null,
          unpacked: false,
          limitations: [],
          adapterKey: `cpio:${String(headerOffset)}`,
          formatMetadata: metadata,
        };
        if (fileType === "file") {
          if (!expanded.tryCharge(header.filesize)) {
            expansionLimit(
              expanded.used + header.filesize,
              headerOffset,
              false,
            );
            break;
          }
          if (linkKey !== undefined && header.filesize === 0) {
            const group = hardLinks.get(linkKey) ?? { aliases: [], bodies: [] };
            group.aliases.push(entries.length);
            hardLinks.set(linkKey, group);
          }
          entries.push({
            ...base,
            kind: "file",
            declaredSize: header.filesize,
            executable: (header.mode & 0o111) !== 0,
            byteOffset: dataOffset,
          });
        } else if (symlink) {
          entries.push({
            ...base,
            kind: "symlink",
            linkTarget: observedSymlinkTarget(
              await read(dataOffset, header.filesize),
            ),
            declaredSize: null,
            executable: false,
            byteOffset: null,
          });
        } else {
          entries.push({
            ...base,
            kind: "directory",
            declaredSize: null,
            executable: false,
            byteOffset: null,
          });
        }
      }
      offset = next;
      endOffset = next;
    }
    resolveHardLinks(false, endOffset, true);

    if (ambiguousLinkGroups > 0)
      limitations.push(
        `${String(ambiguousLinkGroups)} cpio hard-link group(s) store bytes on more than one name; any names that store no bytes are listed without contents.`,
      );
    if (unresolvedLinkGroups > 0)
      limitations.push(
        `${String(unresolvedLinkGroups)} cpio hard-link group(s) had no stored bytes before the walk stopped; their names that store no bytes are listed without contents.`,
      );
    if (endState === "eof")
      limitations.push(
        `The cpio archive ends at byte ${String(endOffset)} without a ${CPIO_TRAILER_NAME} record.`,
      );
    if (variants.has("crc"))
      limitations.push(
        "cpio crc checksums are reported as stored and were not verified.",
      );
    if (absoluteNames > 0)
      limitations.push(
        `${String(absoluteNames)} cpio member name(s) are absolute; each logical path drops the leading "/" and each occurrence's source_path keeps the stored name.`,
      );
    if (redundantNames > 0)
      limitations.push(redundantSegmentsLimitation("cpio", redundantNames));
    if (directoryBodies > 0)
      limitations.push(
        `${String(directoryBodies)} cpio directory record(s) declare file bytes; those bytes were not read.`,
      );
    if (firstNonzeroPadding !== undefined)
      limitations.push(
        `The first nonzero byte in cpio alignment padding is at byte ${String(firstNonzeroPadding)}. It is outside the declared member names and file data.`,
      );
    if (unsafeNames > 0)
      limitations.push(
        `${String(unsafeNames)} cpio member name(s) could not be decoded or represented as safe paths.`,
      );

    return {
      entries,
      omissions,
      ...(terminalFailure === undefined ? {} : { terminalFailure }),
      coverage: {
        status:
          endState === "trailer" &&
          unsafeNames === 0 &&
          directoryBodies === 0 &&
          ambiguousLinkGroups === 0 &&
          firstNonzeroPadding === undefined
            ? "complete"
            : "unknown",
        limitations,
      },
      formatMetadata: {
        kind: "cpio",
        variants: [...variants].sort(),
        archive_count: archiveIndex + 1,
        record_count: records,
        end_state: endState,
        end_offset: endOffset,
      },
    };
  }
}
