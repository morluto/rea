import {
  DEFAULT_DOTNET_RESOURCES_READER_LIMITS,
  type DotnetResourcesReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  DOTNET_RESOURCE_VALUE_HEAD_BYTES,
  decodeDotnetResourceName,
  dotnetResourceNameHash,
  readDotnetResourceName,
  readDotnetResourceSetHeader,
  readDotnetResourceValue,
  type DotnetResourceNameRecord,
  type DotnetResourceSetHeader,
  type DotnetResourcesEntryMetadata,
  type DotnetResourcesMetadata,
} from "../domain/managed/dotnetResources.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  normalizeArtifactPath,
  type ArtifactEntry,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

/** First header read; larger headers grow the read up to `header_bytes`. */
const INITIAL_HEADER_READ = 64 * 1024;
/** Entry heads are read through windows of the data section this large. */
const DATA_WINDOW_BYTES = 64 * 1024;

type Read = (offset: number, length: number) => Promise<Buffer>;

/** A resource name as a logical path, or null when it is not a safe path. */
const logicalResourcePath = (name: string): string | null => {
  try {
    return normalizeArtifactPath(name);
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

/** Serve entry heads from windows of the data section, read in offset order. */
class DataWindow {
  #start = 0;
  #bytes: Buffer = Buffer.alloc(0);

  constructor(
    private readonly read: Read,
    private readonly end: number,
  ) {}

  async head(offset: number, length: number): Promise<Buffer> {
    const end = offset + length;
    if (offset < this.#start || end > this.#start + this.#bytes.length) {
      this.#start = offset;
      this.#bytes = await this.read(
        offset,
        Math.min(this.end - offset, Math.max(length, DATA_WINDOW_BYTES)),
      );
    }
    return this.#bytes.subarray(offset - this.#start, end - this.#start);
  }
}

interface NamedRecord {
  readonly index: number;
  readonly name: string;
  readonly dataOffset: number;
}

export class DotnetResourcesArtifactReader extends PositionalArtifactReader<
  DotnetResourcesMetadata,
  ArtifactEntry
> {
  override readonly format = "dotnet-resources" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: DotnetResourcesReaderLimits = DEFAULT_DOTNET_RESOURCES_READER_LIMITS,
  ) {
    super(path, ".NET resource set", admitted);
  }

  formatMetadata(): DotnetResourcesMetadata | undefined {
    return this.snapshotMetadata((metadata) => ({
      ...metadata,
      type_names: [...metadata.type_names],
    }));
  }

  #limit(
    field: keyof DotnetResourcesReaderLimits,
    required: number,
  ): ArtifactReaderFailure {
    return artifactReaderLimitFailure(
      `artifact_limits.dotnet_resources.${field}`,
      this.limits[field],
      field === "header_bytes" ? "bytes" : "count",
      required,
    );
  }

  /** Read the headers, growing the prefix until they fit. */
  async #header(
    read: Read,
    fileSize: number,
  ): Promise<DotnetResourceSetHeader> {
    let length = Math.min(
      fileSize,
      INITIAL_HEADER_READ,
      this.limits.header_bytes,
    );
    for (;;) {
      const parsed = readDotnetResourceSetHeader(
        await read(0, length),
        fileSize,
        this.limits,
      );
      if (parsed.ok) return parsed.value;
      const failure = parsed.error;
      if (failure.kind === "malformed")
        throw malformedArtifact(this.format, failure.reason);
      if (failure.kind === "limit")
        throw this.#limit(failure.field, failure.required);
      if (failure.required > this.limits.header_bytes)
        throw this.#limit("header_bytes", failure.required);
      length = Math.min(
        fileSize,
        this.limits.header_bytes,
        Math.max(failure.required, length * 2),
      );
    }
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<
    PositionalArtifactEntries<DotnetResourcesMetadata, ArtifactEntry>
  > {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    const header = await this.#header(read, fileSize);
    this.assertOpen(signal);

    const nameSection = await read(
      header.nameSectionOffset,
      header.dataSectionOffset - header.nameSectionOffset,
    );
    const dataBytes = fileSize - header.dataSectionOffset;
    // Every record with a data offset bounds its neighbors' data, whether or
    // not its name decodes; names are decoded within the retained budget.
    const located: (DotnetResourceNameRecord & { readonly index: number })[] =
      [];
    let malformedNames = 0;
    for (let index = 0; index < header.resourceCount; index += 1) {
      const record = readDotnetResourceName(
        nameSection,
        header.namePositions[index]!,
      );
      // An entry needs at least its type code inside the data section.
      if (
        !record.ok ||
        record.value.dataOffset < 0 ||
        record.value.dataOffset >= dataBytes
      ) {
        malformedNames += 1;
        continue;
      }
      located.push({ index, ...record.value });
    }
    const records: NamedRecord[] = [];
    let undecodableNames = 0;
    let hashMismatches = 0;
    let retainedNameBytes = 0;
    let terminalFailure: ArtifactReaderFailure | undefined;
    for (const { index, nameBytes, dataOffset } of located) {
      // Several table entries may share one stored name; each retains a copy.
      retainedNameBytes += nameBytes.length;
      if (retainedNameBytes > this.limits.retained_name_bytes) {
        terminalFailure = this.#limit("retained_name_bytes", retainedNameBytes);
        break;
      }
      const name = decodeDotnetResourceName(nameBytes);
      if (name === null) {
        undecodableNames += 1;
        continue;
      }
      if (dotnetResourceNameHash(name) !== header.nameHashes[index])
        hashMismatches += 1;
      records.push({ index, name, dataOffset });
    }
    const hashesSorted = header.nameHashes.every(
      (hash, index) => index === 0 || header.nameHashes[index - 1]! <= hash,
    );

    // An entry's data runs to the next entry's data or the end of the set.
    const starts = [
      ...new Set(located.map(({ dataOffset }) => dataOffset)),
    ].sort((left, right) => left - right);
    const extentOf = new Map<number, number>();
    starts.forEach((start, position) =>
      extentOf.set(start, (starts[position + 1] ?? dataBytes) - start),
    );
    records.sort((left, right) => left.dataOffset - right.dataOffset);

    const window = new DataWindow(read, fileSize);
    const entries: ArtifactEntry[] = [];
    let malformedValues = 0;
    let unsafeNames = 0;
    let serialized = 0;
    for (const record of records) {
      this.assertOpen(signal);
      const offset = header.dataSectionOffset + record.dataOffset;
      const extent = extentOf.get(record.dataOffset)!;
      const value = readDotnetResourceValue(
        await window.head(
          offset,
          Math.min(extent, DOTNET_RESOURCE_VALUE_HEAD_BYTES),
        ),
        extent,
        header.version,
        header.typeNames,
      );
      if (!value.ok) {
        malformedValues += 1;
        continue;
      }
      const path = logicalResourcePath(record.name);
      if (path === null) {
        unsafeNames += 1;
        continue;
      }
      const facts = value.value;
      if (facts.valueKind === "serialized") serialized += 1;
      const formatMetadata: DotnetResourcesEntryMetadata = {
        kind: "dotnet-resources-entry",
        resource_name: record.name,
        data_offset: offset,
        value_kind: facts.valueKind,
        type_code: facts.typeCode,
        type_code_name: facts.typeCodeName,
        user_type_name: facts.userTypeName,
        value: facts.value,
        ...(facts.dateTimeKind === undefined
          ? {}
          : { date_time_kind: facts.dateTimeKind }),
        name_hash_matches:
          dotnetResourceNameHash(record.name) ===
          header.nameHashes[record.index],
      };
      entries.push({
        path,
        kind: "file",
        declaredSize: facts.payloadLength,
        compressedSize: null,
        // A resource set records no permission bits.
        executable: null,
        encrypted: false,
        byteOffset: offset + facts.payloadStart,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey: `dotnet-resources:${String(record.index)}`,
        formatMetadata,
      });
    }

    const limitations: string[] = [];
    if (header.version === 1)
      limitations.push(
        "Version 1 resource sets store every value serialized by its type; values are listed by type name and not decoded.",
      );
    if (serialized > 0)
      limitations.push(
        `${String(serialized)} value(s) are serialized objects; their bytes are listed by type name and never deserialized.`,
      );
    if (hashMismatches > 0)
      limitations.push(
        `${String(hashMismatches)} resource name hash(es) differ from the stored hash table; ResourceReader lookups by those names fail.`,
      );
    if (!hashesSorted)
      limitations.push(
        "The name hash table is not sorted; ResourceReader binary searches can miss names.",
      );
    if (malformedNames > 0)
      limitations.push(
        `${String(malformedNames)} name table record(s) are malformed or point outside the data section.`,
      );
    if (undecodableNames > 0)
      limitations.push(
        `${String(undecodableNames)} resource name(s) are not well-formed UTF-16.`,
      );
    if (malformedValues > 0)
      limitations.push(
        `${String(malformedValues)} resource value(s) are malformed or overrun their data.`,
      );
    if (unsafeNames > 0)
      limitations.push(
        `${String(unsafeNames)} resource name(s) cannot be represented as safe paths.`,
      );
    if (terminalFailure !== undefined)
      limitations.push(terminalFailure.message);

    return {
      entries,
      ...(terminalFailure === undefined ? {} : { terminalFailure }),
      coverage: {
        status:
          terminalFailure === undefined &&
          malformedNames + undecodableNames + malformedValues + unsafeNames ===
            0
            ? "complete"
            : "unknown",
        limitations,
      },
      formatMetadata: {
        kind: "dotnet-resources",
        manager_header_version: header.managerHeaderVersion,
        reader_type: header.readerType,
        resource_set_type: header.resourceSetType,
        set_version: header.version,
        resource_count: header.resourceCount,
        type_names: [...header.typeNames],
        name_hash_mismatches: hashMismatches,
        name_hashes_sorted: hashesSorted,
      },
    };
  }
}
