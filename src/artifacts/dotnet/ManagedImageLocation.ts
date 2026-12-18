import {
  parsePeRecordFacts,
  peRvaToFileOffset,
} from "../../domain/binaryTarget.js";
import { observeMzWindowsHeader } from "../../domain/dosMz.js";
import {
  MANAGED_CLI_HEADER_RESOURCES_PREFIX_BYTES,
  readManagedCliHeaderPrefix,
} from "../../domain/managed/managedCliHeaderPrefix.js";
import { readPeCoffHeader } from "../../domain/peCoffHeader.js";
import type { TargetFailureOf } from "../../domain/targetFailure.js";

const CLI_DIRECTORY = 14;
const CLI_HEADER_BYTES = 72;
const MAX_OPTIONAL_HEADER_BYTES = 4096;
const MZ_PREFIX_BYTES = 64;

export interface FileRange {
  readonly offset: number;
  readonly size: number;
}

export interface ManagedImageLocation {
  readonly metadata: FileRange;
  readonly resources: FileRange | null;
}

export type ManagedImageLocationResult =
  | { readonly state: "located"; readonly location: ManagedImageLocation }
  | { readonly state: "absent" }
  | {
      readonly state: "invalid";
      readonly failure: TargetFailureOf<"malformed" | "truncated">;
    };

type Read = (offset: number, length: number) => Promise<Buffer>;

const malformed = (detail: string): ManagedImageLocationResult => ({
  state: "invalid",
  failure: {
    kind: "malformed",
    format: "dotnet-assembly",
    field: "cli-header",
    detail,
  },
});

export const locateManagedImage = async (
  read: Read,
  fileSize: number,
): Promise<ManagedImageLocationResult> => {
  if (fileSize < MZ_PREFIX_BYTES) return { state: "absent" };
  const observed = observeMzWindowsHeader(
    await read(0, MZ_PREFIX_BYTES),
    fileSize,
  );
  if (observed.state !== "signature-needed" && observed.state !== "declared")
    return { state: "absent" };
  const peOffset = observed.offset;
  const coff = await read(peOffset, Math.min(24, fileSize - peOffset));
  if (coff.length < 24 || coff.toString("latin1", 0, 4) !== "PE\0\0")
    return { state: "absent" };
  const header = readPeCoffHeader(coff.subarray(4));
  if (!header.ok) return { state: "absent" };
  const { optionalHeaderSize, sectionCount } = header.value;
  if (optionalHeaderSize > MAX_OPTIONAL_HEADER_BYTES)
    return { state: "absent" };
  const optional = await read(peOffset + 24, optionalHeaderSize);
  const parsed = parsePeRecordFacts(Buffer.concat([coff, optional]), undefined);
  if (!parsed.ok || parsed.value.metadata.format !== "pe")
    return { state: "absent" };
  if (!parsed.value.metadata.managed) return { state: "absent" };
  const cliDirectory =
    parsed.value.optionalHeader.dataDirectories[CLI_DIRECTORY];
  if (cliDirectory === undefined) return { state: "absent" };

  const sections = await read(
    peOffset + 24 + optionalHeaderSize,
    sectionCount * 40,
  );
  const mapped = (rva: number, size: number): number | undefined =>
    peRvaToFileOffset(
      rva,
      sections,
      sectionCount,
      parsed.value.optionalHeader.sizeOfHeaders,
      size,
    );
  const cliOffset = mapped(cliDirectory.address, CLI_HEADER_BYTES);
  if (cliOffset === undefined || cliDirectory.size < CLI_HEADER_BYTES)
    return malformed("The CLI header cannot be mapped");
  const prefix = await read(
    cliOffset,
    MANAGED_CLI_HEADER_RESOURCES_PREFIX_BYTES,
  );
  const cli = readManagedCliHeaderPrefix(prefix);
  const truncated = (
    availableBytes: number,
    requiredBytes: number,
  ): ManagedImageLocationResult => ({
    state: "invalid",
    failure: {
      kind: "truncated",
      format: "dotnet-assembly",
      detail: "The CLI header is truncated",
      offset: cliOffset,
      field: "cli-header",
      extent: { availableBytes, requiredBytes },
    },
  });
  if (!cli.ok) return truncated(prefix.length, CLI_HEADER_BYTES);
  if (
    cli.value.headerSize < CLI_HEADER_BYTES ||
    cli.value.headerSize > cliDirectory.size
  )
    return malformed("The CLI header declares an invalid size");
  if (cli.value.resources === undefined)
    return truncated(prefix.length, cli.value.headerSize);
  if (cliOffset + cli.value.headerSize > fileSize)
    return truncated(fileSize - cliOffset, cli.value.headerSize);
  const metadataOffset = mapped(
    cli.value.metadata.rva,
    cli.value.metadata.size,
  );
  const inFile = (offset: number, size: number) => offset + size <= fileSize;
  if (
    metadataOffset === undefined ||
    cli.value.metadata.size === 0 ||
    !inFile(metadataOffset, cli.value.metadata.size)
  )
    return malformed("The CLI metadata directory cannot be mapped");
  const { rva, size } = cli.value.resources;
  if (rva === 0 && size === 0)
    return {
      state: "located",
      location: {
        metadata: { offset: metadataOffset, size: cli.value.metadata.size },
        resources: null,
      },
    };
  const resourcesOffset = mapped(rva, size);
  if (resourcesOffset === undefined || !inFile(resourcesOffset, size))
    return malformed("The CLI Resources directory cannot be mapped");
  return {
    state: "located",
    location: {
      metadata: { offset: metadataOffset, size: cli.value.metadata.size },
      resources: { offset: resourcesOffset, size },
    },
  };
};
