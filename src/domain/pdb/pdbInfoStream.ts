import { BINARY_GUID_BYTES, formatBinaryGuid } from "../binaryGuid.js";
import { BinaryReader } from "../binaryContainer.js";
import { malformedInput, unsupportedInput } from "../parseFailure.js";
import { PDB_FORMAT } from "./msfSuperblock.js";

export const PDB_INFO_HEADER_BYTES = 12 + BINARY_GUID_BYTES;
export const PDB_INFO_STREAM = 1;

const GUID_VERSIONS: readonly number[] = [
  20000404, 20030901, 20091201, 20140508,
];

export interface PdbInfo {
  readonly version: number;
  readonly signature: number;
  readonly age: number;
  readonly guid: string;
}

export const parsePdbInfo = (bytes: Buffer): PdbInfo => {
  if (bytes.length < PDB_INFO_HEADER_BYTES)
    throw malformedInput(
      PDB_FORMAT,
      `The PDB info stream has ${String(bytes.length)} bytes; its header needs ${String(PDB_INFO_HEADER_BYTES)}.`,
      { field: "stream[1]" },
    );
  const reader = new BinaryReader(bytes, true, PDB_FORMAT);
  const version = reader.u32(0);
  if (!GUID_VERSIONS.includes(version))
    throw unsupportedInput(
      PDB_FORMAT,
      `PDB info stream version ${String(version)} is not one of the versions known to carry a GUID.`,
      { field: "stream[1].Version", undecodedContent: true },
    );
  return {
    version,
    signature: reader.u32(4),
    age: reader.u32(8),
    guid: formatBinaryGuid(reader, 12),
  };
};
