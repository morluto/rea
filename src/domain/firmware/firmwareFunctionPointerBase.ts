import { readUint16At, readUint32At } from "../binaryContainer.js";

const BASE_STEP_BYTES = 0x20;
const CORE_VECTOR_TABLE_BYTES = 64;
const COMPARISON_BUDGET = 1 << 24;
const MIN_FUNCTION_START_MATCHES = 8;
const MIN_LEAD_OVER_NEXT_BASE = 2;
const YIELD_BYTES = 1024 * 1024;

export interface VectorTableCode {
  readonly tableOffset: number;
  readonly lowestHandler: number;
  readonly resetCode: number;
}

export interface FunctionPointerBase {
  readonly base: number;
  readonly examined: number;
  readonly atFunctionStart: number;
  readonly nextBestBase: number;
}

export const vectorTableFitsBase = (
  { tableOffset, lowestHandler, resetCode }: VectorTableCode,
  base: number,
  totalBytes: number,
): boolean =>
  lowestHandler >= base + tableOffset + CORE_VECTOR_TABLE_BYTES &&
  resetCode < base + totalBytes;

const isThumbFunctionStart = (bytes: Buffer, offset: number): boolean => {
  const first = readUint16At(bytes, offset, true);
  if ((first & 0xff00) === 0xb500) return true;
  return (
    first === 0xe92d &&
    offset + 4 <= bytes.length &&
    (readUint16At(bytes, offset + 2, true) & 0xe000) === 0x4000
  );
};

class HalfwordSet {
  readonly #bits: Uint8Array;

  constructor(readonly bytes: number) {
    this.#bits = new Uint8Array((bytes >>> 4) + 1);
  }

  add(offset: number): void {
    const index = offset >>> 4;
    this.#bits[index] = (this.#bits[index] ?? 0) | (1 << ((offset >>> 1) & 7));
  }

  has(offset: number): boolean {
    return (
      offset >= 0 &&
      offset < this.bytes &&
      (((this.#bits[offset >>> 4] ?? 0) >>> ((offset >>> 1) & 7)) & 1) === 1
    );
  }
}

const everyNth = (values: ReadonlySet<number>, stride: number): Uint32Array => {
  const selected = new Uint32Array(Math.ceil(values.size / stride));
  let index = 0;
  for (const value of values) {
    if (index % stride === 0) selected[index / stride] = value;
    index += 1;
  }
  return selected;
};

const breathe = async (checkActive?: () => void): Promise<void> => {
  checkActive?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  checkActive?.();
};

export const inferBaseFromFunctionPointers = async (
  bytes: Buffer,
  code: VectorTableCode,
  totalBytes: number,
  checkActive?: () => void,
): Promise<FunctionPointerBase | null> => {
  const first =
    Math.ceil(Math.max(0, code.resetCode + 2 - totalBytes) / BASE_STEP_BYTES) *
    BASE_STEP_BYTES;
  const last = code.lowestHandler - code.tableOffset - CORE_VECTOR_TABLE_BYTES;
  if (last < first) return null;

  const functionStarts = new HalfwordSet(bytes.length);
  const pointers = new Set<number>();
  for (let offset = 0; offset + 2 <= bytes.length; offset += 2) {
    if (offset > 0 && offset % YIELD_BYTES === 0) await breathe(checkActive);
    if (isThumbFunctionStart(bytes, offset)) functionStarts.add(offset);
    if ((offset & 3) !== 0 || offset + 4 > bytes.length) continue;
    const word = readUint32At(bytes, offset, true);
    if ((word & 1) === 1 && word > first && word <= last + bytes.length)
      pointers.add(word - 1);
  }

  const bases = Math.floor((last - first) / BASE_STEP_BYTES) + 1;
  const examined = everyNth(
    pointers,
    Math.max(1, Math.ceil((bases * pointers.size) / COMPARISON_BUDGET)),
  );
  await breathe(checkActive);
  let base = first;
  let atFunctionStart = 0;
  let nextBestBase = 0;
  for (let candidate = first; candidate <= last; candidate += BASE_STEP_BYTES) {
    let matches = 0;
    for (const pointer of examined)
      if (functionStarts.has(pointer - candidate)) matches += 1;
    if (matches > atFunctionStart) {
      nextBestBase = atFunctionStart;
      atFunctionStart = matches;
      base = candidate;
    } else if (matches > nextBestBase) nextBestBase = matches;
  }
  return atFunctionStart >= MIN_FUNCTION_START_MATCHES &&
    atFunctionStart >= nextBestBase * MIN_LEAD_OVER_NEXT_BASE
    ? { base, examined: examined.length, atFunctionStart, nextBestBase }
    : null;
};
