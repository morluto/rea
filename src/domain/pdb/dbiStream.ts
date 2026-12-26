import { BinaryReader } from "../binaryContainer.js";
import { malformedInput, unsupportedInput } from "../parseFailure.js";
import { PDB_FORMAT } from "./msfSuperblock.js";

export const DBI_STREAM = 3;
export const DBI_HEADER_BYTES = 64;
const DBI_VERSION_70 = 19990903;
const DBI_ALIGNMENT = 4;
const MODULE_HEADER_BYTES = 64;
const NIL_STREAM_INDEX = 0xffff;
const NEW_BUILD_NUMBER_FORMAT = 0x8000;

export interface DbiHeader {
  readonly version: number;
  readonly age: number;
  readonly buildNumber: number;
  readonly toolchain: { readonly major: number; readonly minor: number } | null;
  readonly machine: number;
  readonly incrementallyLinked: boolean;
  readonly stripped: boolean;
  readonly conflictingTypes: boolean;
  readonly globalStream: number | null;
  readonly publicStream: number | null;
  readonly symbolRecordStream: number | null;
  readonly moduleBytes: number;
}

export interface DbiModuleRecord {
  readonly name: Buffer;
  readonly objectFile: Buffer;
  readonly symbolStream: number | null;
  readonly sourceFiles: number;
}

const SUBSTREAMS = [
  { field: "ModInfoSize", offset: 24, aligned: true },
  { field: "SectionContributionSize", offset: 28, aligned: true },
  { field: "SectionMapSize", offset: 32, aligned: true },
  { field: "SourceInfoSize", offset: 36, aligned: true },
  { field: "TypeServerMapSize", offset: 40, aligned: true },
  { field: "OptionalDbgHeaderSize", offset: 48, aligned: false },
  { field: "ECSubstreamSize", offset: 52, aligned: false },
] as const;

const streamIndex = (value: number): number | null =>
  value === NIL_STREAM_INDEX ? null : value;

const admitSubstreams = (reader: BinaryReader, streamBytes: number): void => {
  let total = DBI_HEADER_BYTES;
  for (const { field, offset, aligned } of SUBSTREAMS) {
    const size = reader.i32(offset);
    if (size < 0 || (aligned && size % DBI_ALIGNMENT !== 0))
      throw malformedInput(
        PDB_FORMAT,
        `DBI ${field} ${String(size)} is negative or not a multiple of 4 bytes.`,
        { field: `stream[3].${field}` },
      );
    total += size;
  }
  if (total !== streamBytes)
    throw malformedInput(
      PDB_FORMAT,
      `The DBI header and its substreams declare ${String(total)} bytes, but the DBI stream has ${String(streamBytes)}.`,
      { field: "stream[3]" },
    );
};

export const parseDbiHeader = (
  bytes: Buffer,
  streamBytes: number,
): DbiHeader => {
  if (bytes.length < DBI_HEADER_BYTES)
    throw malformedInput(
      PDB_FORMAT,
      `The DBI stream has ${String(streamBytes)} bytes; its header needs ${String(DBI_HEADER_BYTES)}.`,
      { field: "stream[3]" },
    );
  const reader = new BinaryReader(bytes, true, PDB_FORMAT);
  const signature = reader.i32(0);
  if (signature !== -1)
    throw malformedInput(
      PDB_FORMAT,
      `DBI version signature is ${String(signature)}, not -1.`,
      { field: "stream[3].VersionSignature" },
    );
  const version = reader.u32(4);
  if (version < DBI_VERSION_70)
    throw unsupportedInput(
      PDB_FORMAT,
      `DBI stream version ${String(version)} is older than ${String(DBI_VERSION_70)}, the oldest layout that is read.`,
      { field: "stream[3].VersionHeader", undecodedContent: true },
    );
  admitSubstreams(reader, streamBytes);
  const buildNumber = reader.u16(14);
  const flags = reader.u16(56);
  return {
    version,
    age: reader.u32(8),
    buildNumber,
    toolchain:
      (buildNumber & NEW_BUILD_NUMBER_FORMAT) === 0
        ? null
        : { major: (buildNumber >> 8) & 0x7f, minor: buildNumber & 0xff },
    machine: reader.u16(58),
    incrementallyLinked: (flags & 0x1) !== 0,
    stripped: (flags & 0x2) !== 0,
    conflictingTypes: (flags & 0x4) !== 0,
    globalStream: streamIndex(reader.u16(12)),
    publicStream: streamIndex(reader.u16(16)),
    symbolRecordStream: streamIndex(reader.u16(20)),
    moduleBytes: reader.i32(24),
  };
};

const terminatedText = (
  bytes: Buffer,
  start: number,
  field: string,
): Buffer => {
  const end = start > bytes.length ? -1 : bytes.indexOf(0, start);
  if (end < 0)
    throw malformedInput(
      PDB_FORMAT,
      `${field} has no terminator inside the DBI module list.`,
      { field },
    );
  return bytes.subarray(start, end);
};

export function* dbiModuleRecords(
  bytes: Buffer,
): Generator<DbiModuleRecord, void, undefined> {
  const reader = new BinaryReader(bytes, true, PDB_FORMAT);
  let at = 0;
  for (let index = 0; at < bytes.length; index++) {
    const owner = `module[${String(index)}]`;
    if (at + MODULE_HEADER_BYTES > bytes.length)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} has ${String(bytes.length - at)} bytes; its header needs ${String(MODULE_HEADER_BYTES)}.`,
        { field: owner },
      );
    const name = terminatedText(
      bytes,
      at + MODULE_HEADER_BYTES,
      `${owner}.ModuleName`,
    );
    const objectStart = at + MODULE_HEADER_BYTES + name.length + 1;
    const objectFile = terminatedText(
      bytes,
      objectStart,
      `${owner}.ObjFileName`,
    );
    yield {
      name,
      objectFile,
      symbolStream: streamIndex(reader.u16(at + 34)),
      sourceFiles: reader.u16(at + 48),
    };
    const end = objectStart + objectFile.length + 1;
    at = Math.ceil(end / DBI_ALIGNMENT) * DBI_ALIGNMENT;
  }
}
