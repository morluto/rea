import { z } from "zod";

import {
  readMachoHeaderPrefixFacts,
  type FatSliceDeclaration,
} from "./apple/machoContainer.js";
import {
  MachoLoadCommandCursor,
  machoCommandTableIssue,
  readMachoLoadCommandDeclarations,
} from "./apple/machoLoadCommands.js";
import { LC } from "./apple/machoLoadCommandCodes.js";
import { digestSchema } from "./digests.js";
import { localPathStringSchema } from "./localPath.js";
import {
  malformedInput,
  ParseFailureError,
  truncatedInput,
} from "./parseFailure.js";
import { err, ok, type Result } from "./result.js";

export const MACHO_UUID_PATTERN =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u;

export const machODebugCompanionCommitmentShape = {
  source_path: localPathStringSchema,
  uuid: z.string().regex(MACHO_UUID_PATTERN),
  member_sha256: digestSchema,
} as const;

export const machODebugCompanionCommitmentSchema = z.strictObject(
  machODebugCompanionCommitmentShape,
);
export type MachODebugCompanionCommitment = z.infer<
  typeof machODebugCompanionCommitmentSchema
>;

const UUID_BYTES = 16;
const MACHO_FORMAT = "mach-o";

export type MachOUuidParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

export const rebaseMachoParseFailure = (
  failure: MachOUuidParseError,
  baseOffset: number,
): MachOUuidParseError => {
  if (baseOffset === 0 || failure.failure.offset === undefined) return failure;
  const site = {
    offset: baseOffset + failure.failure.offset,
    ...(failure.failure.field === undefined
      ? {}
      : { field: failure.failure.field }),
    ...(failure.failure.kind === "truncated" &&
    failure.failure.extent !== undefined
      ? { extent: failure.failure.extent }
      : {}),
    cause: failure,
  };
  return failure.kind === "truncated"
    ? truncatedInput(failure.failure.format, failure.failure.detail, site)
    : malformedInput(failure.failure.format, failure.failure.detail, site);
};

export const fatSliceRangeParseFailure = (
  slice: Pick<FatSliceDeclaration, "offset" | "size">,
  fileSize: number,
  reason: string,
): MachOUuidParseError => {
  const site = { offset: slice.offset, field: "fat_arch" };
  return slice.offset > fileSize || slice.size > fileSize - slice.offset
    ? truncatedInput(MACHO_FORMAT, reason, {
        ...site,
        extent: {
          availableBytes: Math.max(0, fileSize - slice.offset),
          requiredBytes: slice.size,
        },
      })
    : malformedInput(MACHO_FORMAT, reason, site);
};

export interface MachOUuidEntry {
  readonly cpuType: number;
  readonly cpuSubtypeBase: number;
  readonly uuid: string | null;
}

const formatUuid = (raw: Buffer): string => {
  const hex = raw.toString("hex").toUpperCase();
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
};

export interface MachOUuidRead {
  readonly offset: number;
  readonly length: number;
}

export interface MachOImageUuid {
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly uuid: string | null;
}

export function* machoUuidReads(
  imageSize: number,
): Generator<
  MachOUuidRead,
  Result<MachOImageUuid, MachOUuidParseError>,
  Buffer
> {
  if (imageSize < 4)
    return err(
      truncatedInput(MACHO_FORMAT, "Mach-O header is truncated", {
        offset: 0,
        field: "magic",
        extent: { availableBytes: imageSize, requiredBytes: 4 },
      }),
    );
  const magicBytes = yield { offset: 0, length: 4 };
  if (magicBytes.length < 4)
    return err(
      truncatedInput(MACHO_FORMAT, "Mach-O header is truncated", {
        offset: 0,
        field: "magic",
        extent: { availableBytes: magicBytes.length, requiredBytes: 4 },
      }),
    );
  const prefix = readMachoHeaderPrefixFacts(magicBytes);
  if (prefix.format === null)
    return err(
      malformedInput(MACHO_FORMAT, "not a Mach-O image", {
        offset: 0,
        field: "magic",
      }),
    );
  const { headerSize } = prefix.format;
  if (imageSize < headerSize)
    return err(
      truncatedInput(
        MACHO_FORMAT,
        "Mach-O header is truncated before its load commands",
        {
          offset: 0,
          field: "mach_header",
          extent: { availableBytes: imageSize, requiredBytes: headerSize },
        },
      ),
    );
  const header = yield { offset: 0, length: headerSize };
  const declarations = readMachoLoadCommandDeclarations(header, imageSize);
  if (!declarations.ok)
    return err(
      truncatedInput(MACHO_FORMAT, declarations.error.message, {
        offset: 0,
        field: "mach_header",
        extent: declarations.error.extent,
      }),
    );
  if (declarations.value === null)
    return err(
      malformedInput(MACHO_FORMAT, "not a Mach-O image", {
        offset: 0,
        field: "magic",
      }),
    );
  const tableIssue = machoCommandTableIssue(declarations.value, imageSize);
  if (tableIssue !== null)
    return err(
      tableIssue.kind === "extent"
        ? truncatedInput(MACHO_FORMAT, tableIssue.message, {
            offset: headerSize,
            field: "sizeofcmds",
            extent: {
              availableBytes: imageSize - headerSize,
              requiredBytes: declarations.value.commandBytes,
            },
          })
        : malformedInput(MACHO_FORMAT, tableIssue.message, {
            offset: 16,
            field: "ncmds",
          }),
    );
  const {
    identity: { cpuType, cpuSubtype },
  } = declarations.value;
  const commands = new MachoLoadCommandCursor(declarations.value);
  let observed: string | null = null;
  while (commands.nextOffset !== null) {
    const commandOffset = headerSize + commands.nextOffset;
    const commandHeader = yield { offset: commandOffset, length: 8 };
    if (commandHeader.length < 8)
      return err(
        truncatedInput(MACHO_FORMAT, "load command header is truncated", {
          offset: commandOffset,
          field: "load_command",
          extent: { availableBytes: commandHeader.length, requiredBytes: 8 },
        }),
      );
    const frame = commands.read(commandHeader);
    if (!frame.ok)
      return err(
        malformedInput(MACHO_FORMAT, frame.error, {
          offset: commandOffset,
          field: "load_command",
        }),
      );
    if (frame.value.command === LC.UUID) {
      if (frame.value.size < 8 + UUID_BYTES)
        return err(
          malformedInput(MACHO_FORMAT, "LC_UUID load command is truncated", {
            offset: commandOffset,
            field: "LC_UUID",
          }),
        );
      if (observed !== null)
        return err(
          malformedInput(
            MACHO_FORMAT,
            "Mach-O image declares more than one LC_UUID",
            { offset: commandOffset, field: "LC_UUID" },
          ),
        );
      const payload = yield { offset: commandOffset + 8, length: UUID_BYTES };
      if (payload.length < UUID_BYTES)
        return err(
          truncatedInput(MACHO_FORMAT, "LC_UUID load command is truncated", {
            offset: commandOffset + 8,
            field: "LC_UUID",
            extent: {
              availableBytes: payload.length,
              requiredBytes: UUID_BYTES,
            },
          }),
        );
      observed = formatUuid(payload);
    }
  }
  const finished = commands.finish();
  if (!finished.ok)
    return err(
      malformedInput(MACHO_FORMAT, finished.error, {
        offset: headerSize,
        field: "sizeofcmds",
      }),
    );
  return ok({ cpuType, cpuSubtype, uuid: observed });
}

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export const usableMachOUuid = (uuid: string | null): uuid is string =>
  uuid !== null && uuid !== ZERO_UUID;

export type MachOCompanionSliceMatch<Entry> =
  | { readonly status: "matched"; readonly uuid: string; readonly entry: Entry }
  | { readonly status: "no-match" }
  | { readonly status: "ambiguous-slice" };

export const matchMachOCompanionEntries = <Entry extends MachOUuidEntry>(
  selected: {
    readonly cpuType: number;
    readonly cpuSubtypeBase: number;
    readonly uuid: string;
  },
  companionEntries: readonly Entry[],
): Result<MachOCompanionSliceMatch<Entry>, string> => {
  if (!usableMachOUuid(selected.uuid))
    return err("the executable declares no LC_UUID to match against");
  const applicable = companionEntries.filter(
    ({ cpuType, cpuSubtypeBase }) =>
      cpuType === selected.cpuType &&
      cpuSubtypeBase === selected.cpuSubtypeBase,
  );
  if (applicable.length === 0) return ok({ status: "no-match" });
  if (applicable.length > 1) {
    const claimsTarget = applicable.some(
      ({ uuid }) => usableMachOUuid(uuid) && uuid === selected.uuid,
    );
    return ok(
      claimsTarget ? { status: "ambiguous-slice" } : { status: "no-match" },
    );
  }
  const entry = applicable[0];
  return ok(
    entry?.uuid === selected.uuid
      ? { status: "matched", uuid: selected.uuid, entry }
      : { status: "no-match" },
  );
};
