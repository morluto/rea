import { setImmediate } from "node:timers/promises";

import { BinaryResourceFailure } from "../../domain/binaryContainer.js";
import { malformedInput } from "../../domain/parseFailure.js";
import { PDB_FORMAT } from "../../domain/pdb/msfSuperblock.js";
import {
  PDB_LIMITATIONS,
  type InspectPdbInput,
  type Pdb,
  type PdbDbi,
  type PdbModule,
  type PdbStoredName,
  type PdbStream,
  type PdbUnreadContent,
} from "../../domain/native/pdb.js";
import {
  DBI_HEADER_BYTES,
  DBI_STREAM,
  dbiModuleRecords,
  parseDbiHeader,
  type DbiHeader,
  type DbiModuleRecord,
} from "../../domain/pdb/dbiStream.js";
import {
  MsfBlockClaims,
  msfBlockMapRange,
  msfStreamRanges,
  parseMsfBlockMap,
  parseMsfDirectory,
  type MsfByteRange,
  type MsfStream,
  type MsfStreamTable,
} from "../../domain/pdb/msfDirectory.js";
import {
  parseMsfSuperblock,
  type MsfSuperblock,
} from "../../domain/pdb/msfSuperblock.js";
import {
  parsePdbInfo,
  PDB_INFO_HEADER_BYTES,
  PDB_INFO_STREAM,
} from "../../domain/pdb/pdbInfoStream.js";
import { jsonControlEscapeLength } from "../../domain/jsonStringByteLength.js";
import {
  decodeUtf8PreservingBomOrNull,
  isStrictUtf8,
} from "../../domain/strictUtf8.js";
import {
  assertArtifactReadActive,
  readAdmittedRange,
  type StableArtifactHandle,
} from "../../resources/index.js";

export const PDB_TEXT_LIMIT = "max_text_bytes";
const YIELD_EVERY = 4096;
const TYPE_STREAM = 2;
const ID_STREAM = 4;
const EMPTY = Buffer.alloc(0);

const JSON_ESCAPED_QUOTE_BYTES = 2;

const storedNameBytes = (bytes: Buffer): number => {
  if (!isStrictUtf8(bytes)) return bytes.length * 2;
  let size = 0;
  for (const byte of bytes)
    size +=
      byte < 0x20
        ? jsonControlEscapeLength(byte)
        : byte === 0x22 || byte === 0x5c
          ? JSON_ESCAPED_QUOTE_BYTES
          : 1;
  return size;
};

const storedName = (bytes: Buffer): PdbStoredName => {
  const text = decodeUtf8PreservingBomOrNull(bytes);
  return text === null ? { text, bytes_hex: bytes.toString("hex") } : { text };
};

export const readStream = async (
  handle: StableArtifactHandle,
  { blockSize }: MsfSuperblock,
  stream: MsfStream,
  span: MsfByteRange,
): Promise<Buffer> => {
  const ranges = [...msfStreamRanges(stream, blockSize, span)];
  if (ranges.length === 1)
    return readAdmittedRange(
      "PDB",
      handle,
      ranges[0]!.offset,
      ranges[0]!.length,
    );
  const total = ranges.reduce((sum, range) => sum + range.length, 0);
  handle.admit?.(total);
  const joined = Buffer.allocUnsafe(total);
  let written = 0;
  for (const range of ranges) {
    const part = await readAdmittedRange(
      "PDB",
      handle,
      range.offset,
      range.length,
    );
    joined.set(part, written);
    written += part.length;
  }
  return joined;
};

export const readContainer = async (handle: StableArtifactHandle) => {
  const superblock = parseMsfSuperblock(handle.prefix, handle.size);
  const claims = new MsfBlockClaims(superblock);
  const mapRange = msfBlockMapRange(superblock, claims);
  const directory = parseMsfBlockMap(
    superblock,
    await readAdmittedRange("PDB", handle, mapRange.offset, mapRange.length),
    claims,
  );
  const streams = parseMsfDirectory(
    superblock,
    await readStream(handle, superblock, directory, {
      offset: 0,
      length: superblock.directoryBytes,
    }),
    claims,
  );
  return { superblock, streams };
};

interface Page<Row> {
  readonly total: number;
  readonly rows: readonly Row[];
}

const requireStreamIndex = (
  streams: MsfStreamTable,
  index: number | null,
  field: string,
): void => {
  if (
    index !== null &&
    (index >= streams.count || streams.bytes(index) === null)
  )
    throw malformedInput(
      PDB_FORMAT,
      `${field} names stream ${String(index)}, which the container's ${String(streams.count)}-stream directory does not hold or marks as deleted.`,
      { field },
    );
};

const pageModules = async (
  bytes: Buffer,
  streams: MsfStreamTable,
  input: InspectPdbInput,
  signal: AbortSignal | undefined,
): Promise<Page<PdbModule>> => {
  const offset = input.view === "modules" ? input.offset : 0;
  const limit = input.view === "modules" ? input.limit : 0;
  const selected: DbiModuleRecord[] = [];
  let total = 0;
  let textBytes = 0;
  for (const record of dbiModuleRecords(bytes)) {
    requireStreamIndex(
      streams,
      record.symbolStream,
      `module[${String(total)}].ModuleSymStream`,
    );
    if (total >= offset && selected.length < limit) {
      selected.push(record);
      textBytes +=
        storedNameBytes(record.name) + storedNameBytes(record.objectFile);
    }
    total++;
    if (total % YIELD_EVERY === 0) {
      await setImmediate();
      assertArtifactReadActive(signal);
    }
  }
  if (textBytes > input.max_text_bytes)
    throw new BinaryResourceFailure(
      "structure",
      input.max_text_bytes,
      `The selected module names need ${String(textBytes)} bytes, above max_text_bytes (${String(input.max_text_bytes)})`,
      PDB_TEXT_LIMIT,
      "bytes",
      textBytes,
    );
  return {
    total,
    rows: selected.map((record, index) => ({
      index: offset + index,
      name: storedName(record.name),
      object_file: storedName(record.objectFile),
      symbol_stream: record.symbolStream,
      source_file_count: record.sourceFiles,
    })),
  };
};

const pageStreams = (
  streams: MsfStreamTable,
  input: InspectPdbInput,
): Page<PdbStream> => {
  const rows: PdbStream[] = [];
  if (input.view === "streams") {
    const end = Math.min(streams.count, input.offset + input.limit);
    for (let index = input.offset; index < end; index++) {
      const { bytes, blocks } = streams.stream(index)!;
      rows.push({ index, bytes, blocks: blocks.length });
    }
  }
  return { total: streams.count, rows };
};

const unreadContent = (
  streams: MsfStreamTable,
  dbi: DbiHeader | null,
): PdbUnreadContent[] => {
  const at = (
    content: PdbUnreadContent["content"],
    stream: number | null,
  ): PdbUnreadContent => {
    const bytes = stream === null ? undefined : streams.bytes(stream);
    return {
      content,
      stream: bytes === undefined ? null : stream,
      stream_bytes: bytes ?? null,
    };
  };
  return [
    at("public_symbols", dbi?.symbolRecordStream ?? null),
    at("global_symbols", dbi?.symbolRecordStream ?? null),
    at("types", TYPE_STREAM),
    at("ids", ID_STREAM),
    at("module_symbols", null),
    at("line_information", null),
    at("section_contributions", dbi === null ? null : DBI_STREAM),
    at("frame_data", null),
    at("named_streams", PDB_INFO_STREAM),
  ];
};

const dbiFacts = (dbi: DbiHeader): PdbDbi => ({
  version: dbi.version,
  age: dbi.age,
  build_number: dbi.buildNumber,
  toolchain_version: dbi.toolchain,
  machine: dbi.machine,
  incrementally_linked: dbi.incrementallyLinked,
  stripped: dbi.stripped,
  has_c_types: dbi.hasCTypes,
  global_symbol_stream: dbi.globalStream,
  public_symbol_stream: dbi.publicStream,
  symbol_record_stream: dbi.symbolRecordStream,
});

export const parsePdbFromHandle = async (
  handle: StableArtifactHandle,
  artifact: Pdb["artifact"],
  input: InspectPdbInput,
  signal?: AbortSignal,
): Promise<Pdb> => {
  const { superblock, streams } = await readContainer(handle);
  const read = (index: number, start: number, length: number) => {
    const stream = streams.stream(index);
    const available = (stream?.bytes ?? 0) - start;
    return stream === undefined || available <= 0
      ? Promise.resolve(EMPTY)
      : readStream(handle, superblock, stream, {
          offset: start,
          length: Math.min(length, available),
        });
  };
  const identity = parsePdbInfo(
    await read(PDB_INFO_STREAM, 0, PDB_INFO_HEADER_BYTES),
  );
  const dbiBytes = streams.bytes(DBI_STREAM) ?? 0;
  const dbi =
    dbiBytes === 0
      ? null
      : parseDbiHeader(await read(DBI_STREAM, 0, DBI_HEADER_BYTES), dbiBytes);
  assertArtifactReadActive(signal);
  if (dbi !== null) {
    requireStreamIndex(streams, dbi.globalStream, "DBI.GlobalStreamIndex");
    requireStreamIndex(streams, dbi.publicStream, "DBI.PublicStreamIndex");
    requireStreamIndex(
      streams,
      dbi.symbolRecordStream,
      "DBI.SymRecordStreamIndex",
    );
  }
  const modules = await pageModules(
    await read(DBI_STREAM, DBI_HEADER_BYTES, dbi?.moduleBytes ?? 0),
    streams,
    input,
    signal,
  );
  const streamPage = pageStreams(streams, input);
  const selected = input.view === "modules" ? modules : streamPage;
  const end = input.offset + selected.rows.length;
  return {
    artifact,
    format: "msf-7.00",
    container: {
      block_size: superblock.blockSize,
      block_count: superblock.blockCount,
      free_block_map_block: superblock.freeBlockMapBlock,
      block_map_block: superblock.blockMapBlock,
      directory_bytes: superblock.directoryBytes,
      trailing_bytes:
        handle.size - superblock.blockCount * superblock.blockSize,
    },
    identity,
    dbi: dbi === null ? null : dbiFacts(dbi),
    pe_match: null,
    coverage: {
      streams: { status: "complete", total: streams.count },
      modules: { status: "complete", total: modules.total },
      not_read: unreadContent(streams, dbi),
    },
    page: {
      view: input.view,
      offset: input.offset,
      limit: input.limit,
      returned: selected.rows.length,
      total: selected.total,
      next_offset: end < selected.total ? end : null,
    },
    modules: [...modules.rows],
    streams: [...streamPage.rows],
    limitations: [
      PDB_LIMITATIONS.notRead,
      ...(dbi === null ? [PDB_LIMITATIONS.noDbi] : []),
    ],
  };
};
