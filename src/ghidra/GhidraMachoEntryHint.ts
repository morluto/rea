import { hexLiteral as hex } from "../domain/hexLiteral.js";
import { decodeMachoFixedName } from "../domain/apple/appleMachoNames.js";
import { readMachoCommandNames } from "../domain/apple/machoCommandNames.js";
import {
  MAX_LOAD_COMMAND_BYTES,
  readBoundedMachoLoadCommandTableHeader,
} from "../domain/apple/machoLoadCommands.js";
import {
  admitMachoSegmentCommand,
  machoSegmentHeaderSize,
} from "../domain/apple/machoSegmentHeader.js";
import { parseFailureFromCause } from "../domain/parseFailure.js";

const MH_EXECUTE = 2;
const MACHO_HEADER_BYTES = 32;
const MAX_HINT_RECORDS = 65_536;

export type GhidraSnapshotRangeReader = (
  position: number,
  length: number,
) => Promise<Uint8Array>;

export const isGhidraMainSelector = (procedure: unknown): boolean => {
  if (typeof procedure !== "string") return false;
  const name = procedure.trim().toLowerCase();
  return name === "main" || name === "_main";
};

const readExactly = async (
  read: GhidraSnapshotRangeReader,
  position: number,
  length: number,
): Promise<Uint8Array | undefined> => {
  const bytes = await read(position, length);
  return bytes.byteLength === length ? bytes : undefined;
};

export const ghidraMachoMainEntryCandidate = async (
  read: GhidraSnapshotRangeReader,
  fileSize: number,
): Promise<
  { readonly fileOffset: string; readonly address: string } | undefined
> => {
  const header = await readExactly(
    read,
    0,
    Math.min(MACHO_HEADER_BYTES, fileSize),
  );
  if (header === undefined) return undefined;
  const table = readBoundedMachoLoadCommandTableHeader(header, fileSize);
  if (!table.ok || table.value === null) return undefined;
  const commands = await readExactly(
    read,
    0,
    table.value.headerSize + table.value.commandBytes,
  );
  if (commands === undefined) return undefined;
  let parsed: Awaited<ReturnType<typeof readMachoCommandNames>>;
  try {
    parsed = await readMachoCommandNames(
      (offset, size) =>
        Promise.resolve(commands.subarray(offset, offset + size)),
      fileSize,
      MAX_LOAD_COMMAND_BYTES,
      MAX_HINT_RECORDS,
      undefined,
      table.value,
    );
  } catch (cause: unknown) {
    if (parseFailureFromCause(cause) !== undefined) return undefined;
    throw cause;
  }
  if (parsed.header.fileType !== MH_EXECUTE) return undefined;
  const entrypoints = parsed.commands.flatMap(({ entrypoint }) =>
    entrypoint === undefined ? [] : [entrypoint.offset],
  );
  const [entryOffset] = entrypoints;
  if (
    entrypoints.length !== 1 ||
    entryOffset === undefined ||
    entryOffset === 0n ||
    entryOffset >= BigInt(fileSize)
  )
    return undefined;
  const containing = parsed.commands.filter(
    ({ segment }) =>
      segment !== undefined &&
      segment.fileSize > 0n &&
      segment.fileOffset <= entryOffset &&
      entryOffset - segment.fileOffset < segment.fileSize,
  );
  const [command] = containing;
  if (
    containing.length !== 1 ||
    command?.segmentName === undefined ||
    decodeMachoFixedName(Buffer.from(command.segmentName)) !== "__TEXT" ||
    command.segment === undefined ||
    command.segment.fileOffset !== 0n ||
    command.sections === undefined
  )
    return undefined;
  const admitted = admitMachoSegmentCommand(
    {
      ...command.segment,
      headerSize: machoSegmentHeaderSize(parsed.header.wide),
      sectionCount: command.sections.length,
    },
    command.size,
    parsed.header.wide ? 64 : 32,
    fileSize,
  );
  if (
    !admitted.ok ||
    admitted.value.unmapped ||
    admitted.value.fileAddress !== command.segment.address
  )
    return undefined;
  return {
    fileOffset: hex(entryOffset),
    address: hex(command.segment.address + entryOffset),
  };
};
