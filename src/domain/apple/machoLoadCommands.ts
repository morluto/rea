import { BinaryReader, bufferView } from "../binaryContainer.js";
import { LC } from "./machoLoadCommandCodes.js";
import { err, ok, type Result } from "../result.js";
import type { TruncatedExtent } from "../targetFailure.js";
import {
  machoLoadCommandAlignment,
  readMachoHeaderPrefixFacts,
} from "./machoContainer.js";

export const MACHO_COMMON_HEADER_BYTES = 28;

export const MAX_LOAD_COMMAND_BYTES = 16 * 1024 * 1024;

const MACHO_LOAD_COMMAND_HEADER_BYTES = 8;

export const machoWordReader = (
  bytes: Uint8Array,
  littleEndian: boolean,
): BinaryReader => new BinaryReader(bufferView(bytes), littleEndian, "macho");

export interface MachoLoadCommandTableHeader {
  readonly headerSize: 28 | 32;
  readonly wide: boolean;
  readonly littleEndian: boolean;
  readonly commandCount: number;
  readonly commandBytes: number;
}

export const MACHO_HEADER_FLAGS_OFFSET = 24;

export interface MachoHeaderDeclarations extends MachoLoadCommandTableHeader {
  readonly fileType: number;
  readonly flags: number;
  readonly identity: { readonly cpuType: number; readonly cpuSubtype: number };
}

interface MachoHeaderTruncation {
  readonly message: string;
  readonly extent: TruncatedExtent;
}

const truncatedHeader = (
  wide: boolean,
  headerSize: number,
  availableBytes: number,
  fileSize: number,
): MachoHeaderTruncation => ({
  message: `truncated Mach-O header: a ${wide ? 64 : 32}-bit header needs ${headerSize} bytes; the file has ${fileSize}`,
  extent: { availableBytes, requiredBytes: headerSize },
});

export const readMachoHeaderDeclarations = (
  bytes: Uint8Array,
  fileSize: number,
): Result<MachoHeaderDeclarations | null, MachoHeaderTruncation> => {
  const prefix = readMachoHeaderPrefixFacts(bytes);
  if (prefix.format === null) return ok(null);
  const { wide, headerSize, littleEndian } = prefix.format;
  if (bytes.byteLength < MACHO_COMMON_HEADER_BYTES || prefix.identity === null)
    return err(truncatedHeader(wide, headerSize, bytes.byteLength, fileSize));
  const reader = machoWordReader(bytes, littleEndian);
  const commandBytes = reader.u32(20);
  return ok({
    headerSize,
    wide,
    littleEndian,
    commandCount: reader.u32(16),
    commandBytes,
    fileType: reader.u32(12),
    flags: reader.u32(MACHO_HEADER_FLAGS_OFFSET),
    identity: prefix.identity,
  });
};

export const readMachoLoadCommandDeclarations = (
  bytes: Uint8Array,
  fileSize: number,
): Result<MachoHeaderDeclarations | null, MachoHeaderTruncation> => {
  const parsed = readMachoHeaderDeclarations(bytes, fileSize);
  if (!parsed.ok || parsed.value === null) return parsed;
  const { wide, headerSize } = parsed.value;
  if (bytes.byteLength < headerSize)
    return err(truncatedHeader(wide, headerSize, bytes.byteLength, fileSize));
  return parsed;
};

export const machoCommandTableIssue = (
  {
    commandBytes,
    commandCount,
    headerSize,
  }: Pick<
    MachoLoadCommandTableHeader,
    "commandBytes" | "commandCount" | "headerSize"
  >,
  fileSize: number,
): { readonly kind: "extent" | "count"; readonly message: string } | null => {
  if (commandBytes > fileSize - headerSize)
    return {
      kind: "extent",
      message: `truncated Mach-O load commands: the header declares ${commandBytes} bytes after its ${headerSize}-byte header; the file has ${fileSize}`,
    };
  if (commandCount * MACHO_LOAD_COMMAND_HEADER_BYTES > commandBytes)
    return {
      kind: "count",
      message: `Mach-O load command count ${commandCount} cannot fit in its ${commandBytes}-byte command table`,
    };
  return null;
};

export const readMachoLoadCommandTableHeader = (
  bytes: Uint8Array,
  fileSize: number,
): Result<MachoHeaderDeclarations | null, string> => {
  const parsed = readMachoLoadCommandDeclarations(bytes, fileSize);
  if (!parsed.ok) return err(parsed.error.message);
  if (parsed.value === null) return parsed;
  const issue = machoCommandTableIssue(parsed.value, fileSize);
  return issue === null ? parsed : err(issue.message);
};

export type MachoBoundedCommandTableFailure =
  | { readonly kind: "malformed"; readonly message: string }
  | { readonly kind: "limit"; readonly message: string };

export const readBoundedMachoLoadCommandTableHeader = (
  bytes: Uint8Array,
  fileSize: number,
  maxCommandBytes = MAX_LOAD_COMMAND_BYTES,
): Result<MachoHeaderDeclarations | null, MachoBoundedCommandTableFailure> => {
  const parsed = readMachoLoadCommandTableHeader(bytes, fileSize);
  if (!parsed.ok) return err({ kind: "malformed", message: parsed.error });
  if (parsed.value === null) return ok(null);
  if (parsed.value.commandBytes > maxCommandBytes)
    return err({
      kind: "limit",
      message: `load commands occupy ${String(parsed.value.commandBytes)} bytes, above the ${String(maxCommandBytes)}-byte limit`,
    });
  return ok(parsed.value);
};

export const validateMachoLoadCommandFraming = async (
  table: MachoLoadCommandTableHeader,
  input: {
    readonly prefix: Uint8Array;
    readonly fileSize: number;
    readonly readWindow: (
      offset: number,
      length: number,
    ) => Promise<Uint8Array>;
  },
): Promise<Result<null, string>> => {
  const commands = new MachoLoadCommandCursor(table);
  let window = input.prefix;
  let windowOffset = 0;
  while (commands.nextOffset !== null) {
    const offset = table.headerSize + commands.nextOffset;
    if (
      offset + MACHO_LOAD_COMMAND_HEADER_BYTES <= input.fileSize &&
      (offset < windowOffset ||
        offset + MACHO_LOAD_COMMAND_HEADER_BYTES >
          windowOffset + window.byteLength)
    ) {
      windowOffset = offset;
      window = await input.readWindow(
        offset,
        Math.min(4096, input.fileSize - offset),
      );
    }
    const relative = offset - windowOffset;
    const frame = commands.read(
      relative >= 0
        ? window.subarray(relative, relative + MACHO_LOAD_COMMAND_HEADER_BYTES)
        : new Uint8Array(0),
    );
    if (!frame.ok) return err(frame.error.message);
  }
  return commands.finish();
};

type MachoLoadCommandFailure = {
  readonly offset: number;
  readonly message: string;
} & (
  | { readonly kind: "truncated"; readonly extent: TruncatedExtent }
  | { readonly kind: "malformed" }
);

export class MachoLoadCommandCursor {
  #index = 0;
  #offset = 0;

  constructor(
    private readonly table: Pick<
      MachoLoadCommandTableHeader,
      "wide" | "littleEndian" | "commandCount" | "commandBytes"
    >,
  ) {}

  get nextOffset(): number | null {
    return this.#index < this.table.commandCount ? this.#offset : null;
  }

  read(bytes: Uint8Array): Result<
    {
      readonly index: number;
      readonly offset: number;
      readonly command: number;
      readonly size: number;
    },
    MachoLoadCommandFailure
  > {
    const { commandBytes, littleEndian, wide } = this.table;
    const availableBytes = Math.min(
      commandBytes - this.#offset,
      bytes.byteLength,
    );
    if (availableBytes < MACHO_LOAD_COMMAND_HEADER_BYTES)
      return err({
        kind: "truncated",
        offset: this.#offset,
        message: `load command ${this.#index} starts beyond sizeofcmds`,
        extent: {
          availableBytes,
          requiredBytes: MACHO_LOAD_COMMAND_HEADER_BYTES,
        },
      });
    const reader = machoWordReader(bytes, littleEndian);
    const size = reader.u32(4);
    if (
      size < MACHO_LOAD_COMMAND_HEADER_BYTES ||
      size % machoLoadCommandAlignment(wide) !== 0 ||
      size > commandBytes - this.#offset
    )
      return err({
        kind: "malformed",
        offset: this.#offset,
        message: `load command ${this.#index} at offset ${this.#offset} has invalid cmdsize ${size}`,
      });
    const frame = {
      index: this.#index,
      offset: this.#offset,
      command: reader.u32(0),
      size,
    };
    this.#index += 1;
    this.#offset += size;
    return ok(frame);
  }

  finish(): Result<null, string> {
    return this.#index === this.table.commandCount &&
      this.#offset === this.table.commandBytes
      ? ok(null)
      : err(
          `load commands declare ${this.table.commandCount} commands but sizeofcmds holds ${this.table.commandBytes} bytes`,
        );
  }
}

const DYLD_INFO_WORD_FIELDS = [
  "rebase_off",
  "rebase_size",
  "bind_off",
  "bind_size",
  "weak_bind_off",
  "weak_bind_size",
  "lazy_bind_off",
  "lazy_bind_size",
  "export_off",
  "export_size",
] as const;

const SYMTAB_WORD_FIELDS = ["symoff", "nsyms", "stroff", "strsize"] as const;

const FIXED_WORD_FIELDS: ReadonlyMap<number, readonly string[]> = new Map<
  number,
  readonly string[]
>([
  [LC.SYMTAB, SYMTAB_WORD_FIELDS],
  [LC.SYMSEG, ["offset", "size"]],
  [
    LC.DYSYMTAB,
    [
      "ilocalsym",
      "nlocalsym",
      "iextdefsym",
      "nextdefsym",
      "iundefsym",
      "nundefsym",
      "tocoff",
      "ntoc",
      "modtaboff",
      "nmodtab",
      "extrefsymoff",
      "nextrefsyms",
      "indirectsymoff",
      "nindirectsyms",
      "extreloff",
      "nextrel",
      "locreloff",
      "nlocrel",
    ],
  ],
  [LC.TWOLEVEL_HINTS, ["offset", "nhints"]],
  [LC.PREBIND_CKSUM, ["cksum"]],
  [LC.CODE_SIGNATURE, ["dataoff", "datasize"]],
  [LC.SEGMENT_SPLIT_INFO, ["dataoff", "datasize"]],
  [LC.ENCRYPTION_INFO, ["cryptoff", "cryptsize", "cryptid"]],
  [LC.DYLD_INFO, DYLD_INFO_WORD_FIELDS],
  [LC.DYLD_INFO_ONLY, DYLD_INFO_WORD_FIELDS],
  [LC.FUNCTION_STARTS, ["dataoff", "datasize"]],
  [LC.DATA_IN_CODE, ["dataoff", "datasize"]],
  [LC.DYLIB_CODE_SIGN_DRS, ["dataoff", "datasize"]],
  [LC.ENCRYPTION_INFO_64, ["cryptoff", "cryptsize", "cryptid", "pad"]],
  [LC.LINKER_OPTIMIZATION_HINT, ["dataoff", "datasize"]],
  [LC.DYLD_EXPORTS_TRIE, ["dataoff", "datasize"]],
  [LC.DYLD_CHAINED_FIXUPS, ["dataoff", "datasize"]],
  [LC.ATOM_INFO, ["dataoff", "datasize"]],
  [LC.FUNCTION_VARIANTS, ["dataoff", "datasize"]],
  [LC.FUNCTION_VARIANT_FIXUPS, ["dataoff", "datasize"]],
  [LC.LAZY_LOAD_DYLIB_INFO, ["dataoff", "datasize"]],
]);

export const machoFixedWordFieldNames = (
  command: number,
): readonly string[] | undefined => FIXED_WORD_FIELDS.get(command);

export const decodeMachoFixedWordFields = (
  command: number,
  fieldBytes: Uint8Array,
  littleEndian: boolean,
): Readonly<Record<string, number>> | null | undefined => {
  const names = FIXED_WORD_FIELDS.get(command);
  return names === undefined
    ? undefined
    : decodeMachoWordFields(names, fieldBytes, littleEndian);
};

const decodeMachoWordFields = <Field extends string>(
  names: readonly Field[],
  fieldBytes: Uint8Array,
  littleEndian: boolean,
): Readonly<Record<Field, number>> | null => {
  if (fieldBytes.byteLength < names.length * 4) return null;
  const reader = machoWordReader(fieldBytes, littleEndian);
  return Object.fromEntries(
    names.map((name, index) => [name, reader.u32(index * 4)]),
  ) as Readonly<Record<Field, number>>;
};

export const readMachoDyldInfoCommand = (
  body: Uint8Array,
  littleEndian: boolean,
) =>
  decodeMachoWordFields(DYLD_INFO_WORD_FIELDS, body.subarray(8), littleEndian);

export type MachoSymtabDeclaration = Readonly<
  Record<(typeof SYMTAB_WORD_FIELDS)[number], number>
>;

export const readMachoSymtabCommand = (
  body: Uint8Array,
  littleEndian: boolean,
): MachoSymtabDeclaration | null =>
  decodeMachoWordFields(SYMTAB_WORD_FIELDS, body.subarray(8), littleEndian);

export const admitMachoSymtabRanges = (
  { symoff, nsyms, stroff, strsize }: MachoSymtabDeclaration,
  wide: boolean,
  sliceSize: number,
): {
  readonly width: 12 | 16;
  readonly symbolsEnd: number;
  readonly stringsEnd: number;
} | null => {
  const width = wide ? 16 : 12;
  const symbolsEnd = symoff + nsyms * width;
  const stringsEnd = stroff + strsize;
  return symbolsEnd <= sliceSize && stringsEnd <= sliceSize
    ? { width, symbolsEnd, stringsEnd }
    : null;
};

export const readMachoLinkeditDataCommand = (
  command: number,
  body: Uint8Array,
  littleEndian: boolean,
): { readonly dataOffset: number; readonly dataSize: number } | null => {
  const fields = decodeMachoFixedWordFields(
    command,
    body.subarray(8),
    littleEndian,
  );
  if (fields === null || fields === undefined) return null;
  const { dataoff, datasize } = fields;
  if (dataoff === undefined || datasize === undefined) return null;
  return { dataOffset: dataoff, dataSize: datasize };
};

export type MachoCommandStringFailure =
  | {
      readonly _tag: "InvalidMachoCommandString";
      readonly reason: "truncated-offset" | "unterminated";
    }
  | {
      readonly _tag: "InvalidMachoCommandString";
      readonly reason: "invalid-offset";
      readonly offset: number;
    };

export const readMachoCommandStringBytes = (
  body: Uint8Array,
  minimumOffset: number,
  littleEndian: boolean,
): Result<
  { readonly offset: number; readonly bytes: Uint8Array },
  MachoCommandStringFailure
> => {
  if (body.byteLength < 12)
    return err({
      _tag: "InvalidMachoCommandString",
      reason: "truncated-offset",
    });
  const reader = machoWordReader(body, littleEndian);
  const offset = reader.u32(8);
  if (offset < minimumOffset || offset >= body.byteLength)
    return err({
      _tag: "InvalidMachoCommandString",
      reason: "invalid-offset",
      offset,
    });
  const end = body.indexOf(0, offset);
  if (end < 0)
    return err({ _tag: "InvalidMachoCommandString", reason: "unterminated" });
  return ok({ offset, bytes: body.subarray(offset, end) });
};
