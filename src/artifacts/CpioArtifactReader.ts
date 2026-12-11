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
  currentDirectoryPrefixLimitation,
  malformedArtifact,
  normalizeArtifactPath,
  withoutCurrentDirectoryPrefix,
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

/** Retained bytes charged for each record beyond its name and link target. */
const RECORD_OVERHEAD_BYTES = 512;
/**
 * Retained bytes charged for each stored hard-link body: its group key, map
 * slot and range. Charged for every such record, including one whose name is
 * left out, because the group keeps the body either way.
 */
const LINK_BODY_OVERHEAD_BYTES = 256;
/** Bytes read at a time while skipping the zero padding after a trailer. */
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

/**
 * Logical path for a stored name. The kernel's initramfs unpacker and
 * `cpio -i` without `--absolute-filenames` place `/bin/sh` and `bin/sh` at the
 * same location, so leading slashes and `./` are dropped. Undefined marks the
 * archive root (`.`, `./`, `/`); null marks a name that is not a safe path.
 */
const logicalMemberPath = (name: string): string | null | undefined => {
  const relative = withoutCurrentDirectoryPrefix(name.replace(/^\/+/u, ""));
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

/**
 * One inode's names within an archive. `bodies` counts every record that
 * stores bytes, including one whose name is left out, so a name that stores
 * none is never mistaken for an empty file when its bytes are elsewhere.
 */
interface HardLinkGroup {
  readonly aliases: number[];
  readonly bodies: { readonly offset: number; readonly size: number }[];
}

/** A member name as the kernel reads it: the bytes before the first NUL. */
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

/**
 * Read standalone SVR4 `newc` and `crc` cpio archives, the format of Linux
 * initramfs images. Regular files are served from their stored byte ranges.
 * Hard links whose bytes the writer stored once, on one name, share that
 * range. Device nodes, FIFOs and sockets are reported as omissions.
 */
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
    // Every file occurrence is hashed and can be extracted, including names
    // that repeat one hard link's stored range, so each one is charged.
    const expanded = new Budget(
      this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize),
    );
    let terminalFailure: ArtifactReaderFailure | undefined;
    // Closures below update the state, so keep its declared type unnarrowed.
    let endState = "eof" as CpioMetadata["end_state"];
    let offset = 0;
    let endOffset = 0;
    let archiveIndex = 0;
    let records = 0;
    let unsafeNames = 0;
    let absoluteNames = 0;
    let prefixedNames = 0;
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
    const expansionLimit = (required: number, at: number) => {
      endState = "limit";
      endOffset = at;
      terminalFailure = artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expanded.maximum,
        "bytes",
        required,
        "memory",
      );
      limitations.push(terminalFailure.message);
    };

    /** True when the bytes in [from, to) are all zero. */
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

    /**
     * Read a name field. The kernel compares names up to their first NUL and
     * requires only the field's last byte to be NUL, so writers can pad the
     * field with extra NULs to align file data. Bytes after the first NUL
     * must all be NUL. Only enough of the field to find a name within the
     * allowance is read before the rest is checked in bounded chunks.
     */
    const readName = async (
      nameOffset: number,
      namesize: number,
    ): Promise<CpioName> => {
      const head = await read(
        nameOffset,
        Math.min(
          namesize,
          Math.max(this.limits.path_bytes, CPIO_TRAILER_NAME.length) + 1,
        ),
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

    /**
     * Give the zero-byte names of each hard-link group the one stored range
     * of their group, as the kernel and `cpio -i` do when the writer stored
     * the bytes once (GNU cpio and gen_init_cpio store them on the last
     * name). After a trailer, a group with no stored bytes is an empty file.
     * A group that stores bytes on several names has no single answer, and a
     * group whose bytes were not reached before the walk stopped is unknown;
     * their zero-byte names are listed without contents. Returns false when
     * a name could not be admitted against the expansion allowance.
     */
    const resolveHardLinks = (complete: boolean, at: number): boolean => {
      let admitted = true;
      for (const { aliases, bodies } of hardLinks.values()) {
        if (aliases.length === 0) continue;
        if (bodies.length === 0 && complete) continue;
        const body = bodies.length === 1 ? bodies[0] : undefined;
        if (bodies.length > 1) ambiguousLinkGroups += 1;
        else if (body === undefined) unresolvedLinkGroups += 1;
        for (const index of aliases) {
          const entry = entries[index]!;
          if (body !== undefined && admitted) {
            if (expanded.tryCharge(body.size)) {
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
              expansionLimit(expanded.used + body.size, at);
          }
          entries[index] = withoutContents(entry);
        }
      }
      hardLinks = new Map();
      return admitted;
    };

    /**
     * After a trailer, the kernel skips zero padding and reads another
     * archive if one follows. Returns the next archive's offset, or
     * undefined once the walk is over.
     */
    const afterTrailer = async (from: number): Promise<number | undefined> => {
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
          return position;
        endState = "trailing-data";
        endOffset = position;
        limitations.push(
          `Bytes after the cpio trailer at byte ${String(position)} are not a newc archive and were not read; a Linux initramfs image may continue with a compressed archive here.`,
        );
        return undefined;
      }
      endState = "trailer";
      return undefined;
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
      const name = await readName(nameOffset, header.namesize);
      if (name.kind === "unterminated") {
        stop("malformed", "Unterminated cpio member name", headerOffset);
        break;
      }
      if (name.kind === "long") {
        limit("path_bytes", header.namesize - 1, headerOffset);
        break;
      }
      const next = Math.min(cpioAligned(dataEnd), fileSize);

      if (
        name.kind === "name" &&
        name.bytes.equals(Buffer.from(CPIO_TRAILER_NAME, "latin1"))
      ) {
        if (!resolveHardLinks(true, headerOffset)) break;
        endOffset = next;
        const following = await afterTrailer(next);
        if (following === undefined) {
          offset = fileSize;
          break;
        }
        archiveIndex += 1;
        offset = following;
        continue;
      }

      if (name.kind === "name" && name.bytes.length > this.limits.path_bytes) {
        limit("path_bytes", name.bytes.length, headerOffset);
        break;
      }
      const fileType = cpioFileType(header.mode);
      // Link groups learn where their bytes are before any name is left out.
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
      // A name with bytes other than NUL after its first NUL is not one
      // path, so it is counted with the names that are not safe paths.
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
        offset = next;
        endOffset = next;
        continue;
      }
      if (sourcePath.startsWith("/")) absoluteNames += 1;
      else if (sourcePath.startsWith("./")) prefixedNames += 1;

      const symlink = fileType === "symlink";
      if (symlink && header.filesize > this.limits.path_bytes) {
        limit("path_bytes", header.filesize, headerOffset);
        break;
      }
      const retainedBytes =
        RECORD_OVERHEAD_BYTES +
        2 * (Buffer.byteLength(sourcePath) + Buffer.byteLength(path)) +
        // Each target byte is kept as text and as two UTF-16 hex digits.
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
            expansionLimit(expanded.used + header.filesize, headerOffset);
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
    resolveHardLinks(false, endOffset);

    if (ambiguousLinkGroups > 0)
      limitations.push(
        `${String(ambiguousLinkGroups)} cpio hard-link group(s) store bytes on more than one name; their names that store no bytes are listed without contents.`,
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
    if (prefixedNames > 0)
      limitations.push(currentDirectoryPrefixLimitation("cpio", prefixedNames));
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
          ambiguousLinkGroups === 0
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
