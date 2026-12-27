import { decodeLimit } from "../parseFailure.js";
import { BinaryReader } from "../binaryContainer.js";

export const PE_RESOURCE_DIRECTORY_BYTES = 16;
export const PE_RESOURCE_ENTRY_BYTES = 8;
export const PE_RESOURCE_DATA_ENTRY_BYTES = 16;
export const PE_RESOURCE_NAME_PREFIX_BYTES = 2;
export const PE_RESOURCE_ENTRY_LIMIT = "max_entries";
export const PE_RESOURCE_TYPE_RCDATA = 10;

export const peResourceEntryFailure = (
  required: number,
  maximum: number,
  measurement: "exact" | "minimum",
) =>
  decodeLimit(
    "pe",
    `PE resource directory needs at least ${required} entries; the inspection allowance is ${maximum}.`,
    {
      name: PE_RESOURCE_ENTRY_LIMIT,
      maximum,
      ...(measurement === "exact" ? { required } : { lowerBound: required }),
    },
  );

export const peResourceRangeFits = (
  offset: number,
  bytes: number,
  intervalBytes: number,
): boolean => offset >= 0 && offset <= intervalBytes - bytes;

export const readPeResourceDirectoryFacts = (bytes: Buffer) => {
  const reader = new BinaryReader(bytes, true, "pe");
  const namedEntries = reader.u16(12);
  const idEntries = reader.u16(14);
  return {
    characteristics: reader.u32(0),
    timestamp: reader.u32(4),
    majorVersion: reader.u16(8),
    minorVersion: reader.u16(10),
    namedEntries,
    idEntries,
    entryCount: namedEntries + idEntries,
  };
};

export type PeResourceIdentityDeclaration =
  | { readonly kind: "id"; readonly id: number }
  | { readonly kind: "name"; readonly offset: number };

export const readPeResourceEntryFacts = (bytes: Buffer) => {
  const reader = new BinaryReader(bytes, true, "pe");
  const encodedIdentity = reader.u32(0);
  const encodedTarget = reader.u32(4);
  const identity: PeResourceIdentityDeclaration =
    (encodedIdentity & 0x80000000) === 0
      ? { kind: "id", id: encodedIdentity }
      : { kind: "name", offset: encodedIdentity & 0x7fffffff };
  return {
    identity,
    target: {
      kind:
        (encodedTarget & 0x80000000) === 0
          ? ("data" as const)
          : ("directory" as const),
      offset: encodedTarget & 0x7fffffff,
    },
  };
};

export const readPeResourceNameFacts = (bytes: Buffer) => {
  const utf16Units = new BinaryReader(bytes, true, "pe").u16(0);
  return { utf16Units, payloadBytes: utf16Units * 2 };
};

export const readPeResourceDataEntryFacts = (bytes: Buffer) => {
  const record = new BinaryReader(bytes, true, "pe");
  return {
    rva: record.u32(0),
    size: record.u32(4),
    codePage: record.u32(8),
    reserved: record.u32(12),
  };
};
