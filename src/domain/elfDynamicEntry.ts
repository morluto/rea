import {
  BinaryReader,
  bufferView,
  DEFAULT_NATIVE_STRUCTURE_BYTES,
} from "./binaryContainer.js";
import { truncatedElfRecord } from "./elfRecord.js";
import { err, ok, type Result } from "./result.js";

export const DT_NEEDED = 1n;
export const DT_HASH = 4n;
export const DT_STRTAB = 5n;
export const DT_SYMTAB = 6n;
export const DT_STRSZ = 10n;
export const DT_SYMENT = 11n;
export const DT_RPATH = 15n;
export const DT_RUNPATH = 29n;
export const DT_FLAGS = 30n;
export const DT_GNU_HASH = 0x6ffffef5n;
export const DT_FLAGS_1 = 0x6ffffffbn;

const elfDynamicEntryWidth = (bits: 32 | 64): 8 | 16 => (bits === 64 ? 16 : 8);

export const elfDynamicTableGeometry = (bytes: number, bits: 32 | 64) => {
  const width = elfDynamicEntryWidth(bits);
  const trailingBytes = bytes % width;
  return { width, completeBytes: bytes - trailingBytes, trailingBytes };
};

export const admitElfDynamicDirectory = (
  fileBytes: number,
  span: { readonly offset: bigint; readonly size: bigint },
  bits: 32 | 64,
  maximum: number = DEFAULT_NATIVE_STRUCTURE_BYTES,
): Result<
  { readonly offset: number; readonly size: number; readonly width: number },
  | { readonly kind: "malformed"; readonly message: string }
  | {
      readonly kind: "capacity";
      readonly message: string;
      readonly size: number;
      readonly maximum: number;
    }
> => {
  const malformed = () =>
    err({
      kind: "malformed" as const,
      message: "PT_DYNAMIC is truncated or outside the file",
    });
  if (
    span.offset < 0n ||
    span.size < 0n ||
    span.offset + span.size > BigInt(fileBytes)
  )
    return malformed();
  const size = Number(span.size);
  const { width, trailingBytes } = elfDynamicTableGeometry(size, bits);
  if (trailingBytes !== 0) return malformed();
  if (size > maximum)
    return err({
      kind: "capacity",
      message: `ELF dynamic directory requires ${String(size)} bytes, above the ${String(maximum)}-byte structural allowance`,
      size,
      maximum,
    });
  return ok({ offset: Number(span.offset), size, width });
};

const dynamicReader = (
  bytes: Uint8Array,
  littleEndian: boolean,
): BinaryReader => new BinaryReader(bufferView(bytes), littleEndian, "elf");

const readDynamicWords = (
  reader: BinaryReader,
  offset: number,
  bits: 32 | 64,
) => ({
  tag: bits === 64 ? reader.i64(offset) : BigInt(reader.i32(offset)),
  value: reader.word(offset + bits / 8, bits),
});

export const readElfDynamicEntry = (
  bytes: Uint8Array,
  bits: 32 | 64,
  littleEndian: boolean,
) => {
  const requiredBytes = elfDynamicEntryWidth(bits);
  if (bytes.byteLength < requiredBytes)
    return truncatedElfRecord("ELF dynamic entry is truncated", {
      availableBytes: bytes.byteLength,
      requiredBytes,
    });
  const reader = dynamicReader(bytes, littleEndian);
  return ok(readDynamicWords(reader, 0, bits));
};

type DynamicRow = ReturnType<typeof readDynamicWords> & {
  readonly offset: number;
  readonly singleton: boolean;
};

type DynamicTableFailure<E> =
  | {
      readonly kind: "duplicate-singleton";
      readonly tag: bigint;
      readonly firstOffset: number;
      readonly offset: number;
    }
  | { readonly kind: "visitor"; readonly error: E };

const DYNAMIC_TABLE_CHECKPOINT_ROWS = 4096;

export function* walkElfDynamicTableSteps<E>(
  bytes: Uint8Array,
  {
    bits,
    littleEndian,
  }: { readonly bits: 32 | 64; readonly littleEndian: boolean },
  singletonTags: ReadonlySet<bigint>,
  visit: (row: DynamicRow) => Result<void, E> | void,
): Generator<
  undefined,
  Result<
    {
      readonly terminatorOffset: number | null;
      readonly trailingBytes: number;
    },
    DynamicTableFailure<E>
  >,
  void
> {
  const { width, completeBytes, trailingBytes } = elfDynamicTableGeometry(
    bytes.byteLength,
    bits,
  );
  const reader = dynamicReader(bytes, littleEndian);
  const firstOffsets = new Map<bigint, number>();
  let row = 0;
  for (let offset = 0; offset < completeBytes; offset += width) {
    if (row > 0 && row % DYNAMIC_TABLE_CHECKPOINT_ROWS === 0) yield;
    row += 1;
    const { tag, value } = readDynamicWords(reader, offset, bits);
    if (tag === 0n) return ok({ terminatorOffset: offset, trailingBytes });
    const singleton = singletonTags.has(tag);
    if (singleton) {
      const firstOffset = firstOffsets.get(tag);
      if (firstOffset !== undefined)
        return err({ kind: "duplicate-singleton", tag, firstOffset, offset });
      firstOffsets.set(tag, offset);
    }
    const visited = visit({ tag, value, offset, singleton });
    if (visited !== undefined && !visited.ok)
      return err({ kind: "visitor", error: visited.error });
  }
  return ok({ terminatorOffset: null, trailingBytes });
}

export const walkElfDynamicTable = <E>(
  bytes: Uint8Array,
  options: { readonly bits: 32 | 64; readonly littleEndian: boolean },
  singletonTags: ReadonlySet<bigint>,
  visit: (row: DynamicRow) => Result<void, E> | void,
): Result<
  {
    readonly terminatorOffset: number | null;
    readonly trailingBytes: number;
  },
  DynamicTableFailure<E>
> => {
  const steps = walkElfDynamicTableSteps(bytes, options, singletonTags, visit);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
