import { machoArchitectureName } from "../../domain/apple/machoCpuIdentity.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  admitMachoSymtabRanges,
  readMachoSymtabCommand,
  type MachoSymtabDeclaration,
} from "../../domain/apple/machoLoadCommands.js";
import type { ReadAt } from "../../domain/apple/machoLoadCommandReader.js";
import {
  classifyMachoVersionMinCommand,
  legacyMachoPlatform,
  machoPlatformName,
} from "../../domain/apple/machoPlatform.js";
import type { PrivacyImageSlice } from "../../domain/apple/privacyManifestReport.js";
import {
  requiredReasonSymbol,
  type RequiredReasonSymbol,
} from "../../domain/apple/privacyValueSets.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  bufferByteSource,
  readByteSourceSlice,
} from "../../domain/byteSource.js";
import { nulTerminatedBytes } from "../../domain/nulTerminatedBytes.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import {
  machoSliceRanges,
  readMachoSliceCommands,
  type MachoSliceRange,
} from "./MachoSlices.js";

const FORMAT = "mach-o";
const LONGEST_SYMBOL_BYTES = 128;
const SYMBOL_TYPE = { debug: 0xe0, type: 0x0e, external: 0x01 } as const;

const undefinedSymbols = (
  image: Buffer,
  range: MachoSliceRange,
  table: MachoSymtabDeclaration,
  wide: boolean,
): ReadonlyMap<string, RequiredReasonSymbol> => {
  const ranges = admitMachoSymtabRanges(table, wide, range.size);
  if (ranges === null)
    throw malformedInput(FORMAT, "The symbol table extends beyond its slice");
  const { width, stringsEnd } = ranges;
  const slice = image.subarray(range.offset, range.offset + range.size);
  const symbols = new BinaryReader(
    slice.subarray(table.symoff, table.symoff + table.nsyms * width),
    true,
    FORMAT,
  );
  const strings = slice.subarray(table.stroff, stringsEnd);
  const found = new Map<string, RequiredReasonSymbol>();
  for (let at = 0; at < symbols.bytes.length; at += width) {
    const type = symbols.u8(at + 4);
    if (
      (type & (SYMBOL_TYPE.debug | SYMBOL_TYPE.type)) !== 0 ||
      (type & SYMBOL_TYPE.external) === 0
    )
      continue;
    const value = wide ? symbols.word(at + 8, 64) : BigInt(symbols.u32(at + 8));
    if (value !== 0n) continue;
    const nameOffset = symbols.u32(at);
    if (nameOffset >= strings.length)
      throw malformedInput(FORMAT, "A symbol name is outside the string table");
    const name = Buffer.from(
      nulTerminatedBytes(
        strings.subarray(nameOffset, nameOffset + LONGEST_SYMBOL_BYTES),
      ),
    ).toString("latin1");
    const symbol = requiredReasonSymbol(name);
    if (symbol !== undefined) found.set(name, symbol);
  }
  return found;
};

const readSlice = async (
  image: Buffer,
  readAt: ReadAt,
  range: MachoSliceRange,
): Promise<PrivacyImageSlice> => {
  const platforms = new Set<number>();
  let { architecture } = range;
  let symtab: MachoSymtabDeclaration | null = null;
  try {
    const header = await readMachoSliceCommands(
      readAt,
      range,
      ({ command, body }, { cpuType, cpuSubtype }) => {
        architecture = machoArchitectureName(cpuType, cpuSubtype);
        if (command === LC.BUILD_VERSION && body.length >= 12)
          platforms.add(
            new BinaryReader(Buffer.from(body), true, FORMAT).u32(8),
          );
        const legacy = classifyMachoVersionMinCommand(command, body.length);
        if (legacy?.kind === "exact")
          platforms.add(legacyMachoPlatform(legacy.platform, cpuType));
        if (command === LC.SYMTAB) {
          symtab = readMachoSymtabCommand(body, true);
          if (symtab === null)
            throw malformedInput(FORMAT, "LC_SYMTAB is too short");
        }
      },
    );
    return {
      architecture,
      platforms: [...platforms].map(machoPlatformName),
      symbols:
        symtab === null
          ? new Map()
          : undefinedSymbols(image, range, symtab, header.wide),
      issue: symtab === null ? "The image has no symbol table to read." : null,
    };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return {
      architecture,
      platforms: [...platforms].map(machoPlatformName),
      symbols: new Map(),
      issue: cause.message,
    };
  }
};

export const readRequiredReasonImports = async (
  image: Buffer,
): Promise<readonly PrivacyImageSlice[]> => {
  const source = bufferByteSource(image);
  const readAt: ReadAt = (offset, length) =>
    readByteSourceSlice(source, offset, length);
  const slices: PrivacyImageSlice[] = [];
  for (const range of await machoSliceRanges(readAt, image.length))
    slices.push(
      range.issue === null
        ? await readSlice(image, readAt, range)
        : {
            architecture: range.architecture,
            platforms: [],
            symbols: new Map(),
            issue: range.issue,
          },
    );
  return slices;
};
