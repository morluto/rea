import { NonzeroByteCounts } from "../domain/nonzeroByteCounts.js";
import {
  artifactFileByteSource,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import {
  DEFAULT_GODOT_READER_LIMITS,
  type GodotReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  GODOT_PCK_FIXED_HEADER_BYTES,
  GODOT_PCK_HEADER_PREFIX_BYTES,
  GODOT_PCK_RESERVED_BYTES,
  godotPckDataStartsAfterHeader,
  godotPckHeaderEnd,
  observeGodotPckHeader,
} from "../domain/godotPckFormat.js";
import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  malformedArtifactFor,
  truncatedArtifact,
  assertArtifactReadActive,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import {
  locateGodotPck,
  type GodotPckAdmission,
  type GodotPckLocation,
} from "./GodotPckLocation.js";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import { godotPckByteAccountLimitations } from "./GodotPckByteAccount.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { StoredArtifactExpansion } from "./artifactExpansionAdmission.js";
import { splitArtifactReaderAdmission } from "./ArtifactReaderAdmission.js";

const PACK_DIR_ENCRYPTED = 1;
const PACK_REL_FILEBASE = 2;
const PACK_SPARSE_BUNDLE = 4;
const PACK_FILE_ENCRYPTED = 1;
const PACK_FILE_REMOVAL = 2;
const PACK_FILE_DELTA = 4;
const KNOWN_FILE_FLAGS =
  PACK_FILE_ENCRYPTED | PACK_FILE_REMOVAL | PACK_FILE_DELTA;
const DIRECTORY_CHUNK_BYTES = 64 * 1024;
export class GodotPckArtifactReader extends PositionalArtifactReader<GodotPckMetadata> {
  override readonly format = "godot-pck" as const;
  readonly #location: GodotPckLocation | undefined;
  #header: GodotPckMetadata | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor | GodotPckAdmission,
    private readonly limits: GodotReaderLimits = DEFAULT_GODOT_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    const { source, format } = splitArtifactReaderAdmission(admitted);
    super(path, "Godot PCK", source);
    this.#location = format?.location;
  }

  override formatMetadata(): GodotPckMetadata | undefined {
    return this.#header === undefined ? undefined : { ...this.#header };
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const { metadata: header, limitations: headerLimitations } =
      await readGodotPckHeader(handle, initial.size, signal, this.#location);
    this.#header = header;
    if (header.directory_status !== "available")
      return {
        entries: [],
        coverage: {
          status: "unknown",
          limitations: [
            header.directory_status === "encrypted"
              ? "Godot PCK directory is encrypted; member identities and contents remain unknown."
              : "Godot PCK sparse-bundle member bytes are external and were not traversed.",
            ...headerLimitations,
          ],
        },
      };
    const cursor = new PckCursor(
      handle,
      header.directory_start + 4,
      header.pack_end,
      { signal, limits: this.limits },
    );
    const entries: PositionalArtifactEntry[] = [];
    let retainedBytes = 0;
    let removalRecords = 0;
    for (let index = 0; index < header.declared_file_count; index++) {
      if (index % 256 === 0) await setImmediate();
      assertArtifactReadActive(signal);
      const metadata = await this.#readEntry(
        cursor,
        header,
        index,
        retainedBytes,
      );
      if (metadata === undefined) {
        removalRecords++;
        continue;
      }
      retainedBytes += jsonValueByteLength(
        metadata,
        this.limits.directory_bytes - retainedBytes,
      );
      if (retainedBytes > this.limits.directory_bytes)
        throw metadataLimit(this.limits, retainedBytes);
      entries.push(metadata);
    }
    const directoryEnd = cursor.offset;
    const expansion = new StoredArtifactExpansion();
    for (const entry of entries) {
      if (
        entry.declaredSize > 0 &&
        entry.byteOffset < directoryEnd &&
        entry.byteOffset + entry.declaredSize > header.directory_start
      )
        throw formatFailure(
          `member overlaps the directory: ${entry.sourcePath}`,
        );
      if (!entry.encrypted) expansion.add(entry.declaredSize);
    }
    expansion.admit(header.pack_end - header.pack_start, this.expandedBytes);
    const coverageLimitations = [
      ...headerLimitations,
      ...(removalRecords === 0
        ? []
        : [
            `${String(removalRecords)} Godot PCK patch removal record(s) were omitted from the stored-file inventory.`,
          ]),
      ...(await godotPckByteAccountLimitations(
        header,
        directoryEnd,
        entries,
        (offset, length) =>
          readArtifactFileBytes(
            "godot-pck",
            handle,
            offset,
            length,
            header.pack_end,
            signal,
          ),
      )),
    ];
    await this.verifyCarrier(signal);
    const deltaMembers = entries.filter(
      ({ formatMetadata }) =>
        formatMetadata?.kind === "godot-pck-entry" &&
        (formatMetadata.flags & PACK_FILE_DELTA) !== 0,
    ).length;
    return {
      entries,
      coverage: {
        status: coverageLimitations.length === 0 ? "complete" : "unknown",
        limitations: [
          ...coverageLimitations,
          ...(deltaMembers === 0
            ? []
            : [
                `${String(deltaMembers)} Godot PCK member(s) store delta patches, not finished files.`,
              ]),
        ],
      },
    };
  }
  async #readEntry(
    cursor: PckCursor,
    header: GodotPckMetadata,
    index: number,
    retainedBytes: number,
  ) {
    const pathBytes = await cursor.uint32();
    cursor.requireBytes(pathBytes + (header.format_version === 1 ? 32 : 36));
    if (pathBytes * 18 > this.limits.directory_bytes - retainedBytes)
      throw metadataLimit(this.limits, retainedBytes + pathBytes * 18);
    const pathOffset = cursor.offset;
    const rawPath = await cursor.bytes(pathBytes);
    const offsetSite = { field: "offset", offset: cursor.offset };
    const offset = await cursor.uint64();
    const sizeSite = { field: "size", offset: cursor.offset };
    const size = await cursor.uint64();
    const md5 = (await cursor.bytes(16)).toString("hex");
    const flags = header.format_version === 1 ? 0 : await cursor.uint32();
    if ((flags & ~KNOWN_FILE_FLAGS) !== 0)
      throw new ArtifactReaderFailure(
        "unavailable",
        `Godot unknown member flags are unsupported: 0x${flags.toString(16)}`,
      );
    const { sourcePath, path } = pckMemberPath(rawPath, pathOffset);
    if ((flags & PACK_FILE_REMOVAL) !== 0) return undefined;
    if (header.format_version === 1 && offset === 0n)
      throw new ArtifactReaderFailure(
        "unavailable",
        `Godot PCK patch removal entry is unsupported: ${sourcePath}`,
      );
    const start = toSafeOffset(offset, header.file_base, header.pack_end);
    if (start === undefined)
      throw formatFailure(`${sourcePath} offset exceeds the pack`, offsetSite);
    if (start < header.pack_start)
      throw formatFailure(
        `member starts before the pack: ${sourcePath}`,
        offsetSite,
      );
    if (
      size > 0n &&
      !godotPckDataStartsAfterHeader(
        header.pack_start,
        header.format_version,
        start,
      )
    )
      throw formatFailure(`member overlaps the pack header: ${sourcePath}`);
    if (size > BigInt(header.pack_end - start))
      throw formatFailure(`member exceeds the pack: ${sourcePath}`, sizeSite);
    const zeroMd5 = /^0{32}$/u.test(md5);
    return {
      path,
      sourcePath,
      kind: "file" as const,
      declaredSize: Number(size),
      compressedSize: null,
      executable: false,
      encrypted: (flags & PACK_FILE_ENCRYPTED) !== 0,
      byteOffset: start,
      declaredIntegrity: zeroMd5
        ? null
        : { algorithm: "md5" as const, digest: md5 },
      unpacked: false,
      limitations: [
        ...(zeroMd5
          ? ["Godot PCK declares an all-zero MD5; source integrity is unknown."]
          : []),
        ...((flags & PACK_FILE_DELTA) === 0
          ? []
          : [
              "Godot PCK stores a delta patch for this path, not the finished file. Applying it needs the previous version, from the base pack and any earlier patches.",
            ]),
      ],
      adapterKey: `godot-pck-entry:${String(index)}`,
      formatMetadata: {
        kind: "godot-pck-entry" as const,
        index,
        source_path: sourcePath,
        declared_offset: Number(offset),
        flags,
        md5_status: zeroMd5 ? ("all-zero" as const) : ("declared" as const),
      },
    } satisfies PositionalArtifactEntry;
  }
}

const readGodotPckHeader = async (
  handle: FileHandle,
  size: number,
  signal?: AbortSignal,
  admittedLocation?: GodotPckLocation,
): Promise<{
  metadata: GodotPckMetadata;
  limitations: string[];
}> => {
  const location =
    admittedLocation ??
    (await locateGodotPck(
      artifactFileByteSource(handle, size, signal),
      signal,
    ));
  if (location === undefined)
    throw formatFailure("no standalone header or executable trailer");
  const { start, end, embedded } = location;
  const prefixBytes = Math.min(end - start, GODOT_PCK_HEADER_PREFIX_BYTES);
  const prefix = await readArtifactFileBytes(
    "godot-pck",
    handle,
    start,
    prefixBytes,
    end,
    signal,
  );
  const observed = observeGodotPckHeader(prefix);
  if (observed === undefined)
    throw formatFailure("no standalone header or executable trailer");
  if (observed.state === "truncated")
    throw truncatedArtifact(
      "godot-pck",
      `Godot PCK header needs ${String(observed.requiredBytes)} bytes; the file holds ${String(observed.availableBytes)}`,
      {
        offset: start,
        field: "header",
        availableBytes: observed.availableBytes,
        requiredBytes: observed.requiredBytes,
      },
    );
  if (observed.state === "unsupported-version")
    throw new ArtifactReaderFailure(
      "unavailable",
      `Godot PCK format ${String(observed.formatVersion)} is unsupported; plain formats 1, 2, 3 and 4 are supported`,
    );
  const fixedReader = new BinaryReader(
    prefix.subarray(0, GODOT_PCK_FIXED_HEADER_BYTES),
    true,
    "godot-pck",
  );
  const header = observed.facts;
  const version = header.formatVersion;
  const flags = version === 1 ? 0 : fixedReader.u32(20);
  if (
    (flags & ~(PACK_DIR_ENCRYPTED | PACK_REL_FILEBASE | PACK_SPARSE_BUNDLE)) !==
    0
  )
    throw new ArtifactReaderFailure(
      "unavailable",
      `Godot PCK declares unknown pack flags 0x${flags.toString(16)}`,
    );
  const directoryOffset = version >= 3 ? fixedReader.word(32, 64) : undefined;
  if (directoryOffset !== undefined && directoryOffset > BigInt(end - start)) {
    const availableBytes = end - start;
    const requiredBytes = Number(directoryOffset);
    if (!Number.isSafeInteger(requiredBytes))
      throw formatFailure(
        `directory offset ${String(directoryOffset)} exceeds the supported byte range`,
        { offset: start, field: "directory" },
      );
    throw truncatedArtifact(
      "godot-pck",
      `Godot PCK is truncated: directory offset ${String(directoryOffset)} is past the ${String(availableBytes)}-byte pack`,
      {
        offset: start,
        field: "directory",
        availableBytes,
        requiredBytes,
      },
    );
  }
  const directory =
    directoryOffset === undefined
      ? godotPckHeaderEnd(start, version)
      : start + Number(directoryOffset);
  if (!godotPckDataStartsAfterHeader(start, version, directory))
    throw formatFailure("directory overlaps the pack header");
  const fileBase =
    version === 1
      ? 0
      : toSafeOffset(
          fixedReader.word(24, 64),
          version >= 3 || (flags & PACK_REL_FILEBASE) !== 0 ? start : 0,
          end,
        );
  if (fileBase === undefined)
    throw formatFailure("file base offset exceeds the pack", {
      field: "file_base",
      offset: start + 24,
    });
  const count = new BinaryReader(
    await readArtifactFileBytes("godot-pck", handle, directory, 4, end, signal),
    true,
    "godot-pck",
  ).u32(0);
  const status =
    (flags & PACK_DIR_ENCRYPTED) !== 0
      ? "encrypted"
      : (flags & PACK_SPARSE_BUNDLE) !== 0
        ? "sparse-bundle"
        : "available";
  if (
    status === "available" &&
    count * (version === 1 ? 36 : 40) > end - directory - 4
  )
    throw formatFailure("declared member count cannot fit in the directory");
  const metadata: GodotPckMetadata = {
    kind: "godot-pck",
    format_version: version,
    engine_major: header.engineMajor,
    engine_minor: header.engineMinor,
    engine_patch: header.enginePatch,
    pack_start: start,
    pack_end: end,
    embedded,
    pack_flags: flags,
    file_base: fileBase,
    directory_start: directory,
    declared_file_count: count,
    directory_status: status,
  };
  const headerEnd = godotPckHeaderEnd(0, version);
  const reservedStart = headerEnd - GODOT_PCK_RESERVED_BYTES;
  const reserved = new NonzeroByteCounts();
  reserved.observe(
    prefix.subarray(reservedStart, headerEnd),
    start + reservedStart,
  );
  const limitations =
    reserved.firstNonzero === undefined
      ? []
      : [
          `${String(reserved.nonzeroBytes)} nonzero byte(s) in the reserved Godot PCK header words, the first at offset ${String(reserved.firstNonzero)}, were not interpreted or exposed as entries.`,
        ];
  return { metadata, limitations };
};

const pckMemberPath = (
  raw: Buffer,
  offset: number,
): { sourcePath: string; path: string } => {
  const site = { field: "path", offset };
  let end = raw.length;
  while (end > 0 && raw[end - 1] === 0) end--;
  let sourcePath: string;
  try {
    sourcePath = decodeStrictUtf8(raw.subarray(0, end), "preserve");
  } catch (cause: unknown) {
    throw malformedArtifact("godot-pck", "Godot PCK path is not valid UTF-8", {
      cause,
      ...site,
    });
  }
  if (sourcePath.length === 0 || sourcePath.includes("\0"))
    throw formatFailure("empty or NUL-containing member path", site);
  let path = sourcePath;
  if (sourcePath.startsWith("res://")) {
    let start = 6;
    while (start < sourcePath.length) {
      if (sourcePath[start] === "/") start++;
      else if (
        sourcePath[start] === "." &&
        (start + 1 === sourcePath.length || sourcePath[start + 1] === "/")
      )
        start++;
      else break;
    }
    path = sourcePath.slice(start);
    if (path.length === 0)
      throw formatFailure("empty resource member path", site);
  }
  return { sourcePath, path };
};

class PckCursor {
  #buffer: Buffer = Buffer.alloc(0);
  #bufferReader: BinaryReader = new BinaryReader(
    this.#buffer,
    true,
    "godot-pck",
  );
  #bufferStart = 0;
  constructor(
    private readonly handle: FileHandle,
    private position: number,
    private readonly end: number,
    private readonly options: {
      readonly signal: AbortSignal | undefined;
      readonly limits: GodotReaderLimits;
    },
  ) {}
  get offset(): number {
    return this.position;
  }
  requireBytes(length: number): void {
    if (length > this.end - this.position)
      throw truncatedArtifact(
        "godot-pck",
        "Godot PCK is truncated: directory entry exceeds the pack",
        {
          offset: this.position,
          availableBytes: Math.max(0, this.end - this.position),
          requiredBytes: length,
        },
      );
  }
  async bytes(length: number): Promise<Buffer> {
    if (length > DIRECTORY_CHUNK_BYTES) {
      this.#requireRead(length);
      const value = await readArtifactFileBytes(
        "godot-pck",
        this.handle,
        this.position,
        length,
        this.end,
        this.options.signal,
      );
      this.position += length;
      return value;
    }
    const start = this.#takeBuffered(length) ?? (await this.#refill(length));
    return this.#buffer.subarray(start, start + length);
  }
  #requireRead(length: number): void {
    this.requireBytes(length);
    if (length > this.options.limits.directory_bytes / 18)
      throw metadataLimit(this.options.limits, length * 18);
  }
  #takeBuffered(length: number): number | undefined {
    this.#requireRead(length);
    const start = this.position - this.#bufferStart;
    if (start < 0 || start + length > this.#buffer.length) return undefined;
    this.position += length;
    return start;
  }
  async #refill(length: number): Promise<number> {
    this.#buffer = await readArtifactFileBytes(
      "godot-pck",
      this.handle,
      this.position,
      Math.min(DIRECTORY_CHUNK_BYTES, this.end - this.position),
      this.end,
      this.options.signal,
    );
    this.#bufferReader = new BinaryReader(this.#buffer, true, "godot-pck");
    this.#bufferStart = this.position;
    this.position += length;
    return 0;
  }
  async uint32(): Promise<number> {
    const start = this.#takeBuffered(4) ?? (await this.#refill(4));
    return this.#bufferReader.u32(start);
  }
  async uint64(): Promise<bigint> {
    const start = this.#takeBuffered(8) ?? (await this.#refill(8));
    return this.#bufferReader.word(start, 64);
  }
}

const toSafeOffset = (
  offset: bigint,
  base: number,
  end: number,
): number | undefined => {
  if (base > end || offset > BigInt(end - base)) return undefined;
  return base + Number(offset);
};
const formatFailure = malformedArtifactFor("godot-pck", "Godot PCK");
const metadataLimit = (
  limits: GodotReaderLimits,
  required: number,
): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.godot.directory_bytes",
    limits.directory_bytes,
    "bytes",
    required,
    "memory",
  );
