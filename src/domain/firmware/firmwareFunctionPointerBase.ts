import { readUint16At, readUint32At } from "../binaryContainer.js";

const BASE_STEP_BYTES = 0x20;
const CORE_VECTOR_TABLE_BYTES = 64;
const MIN_FUNCTION_START_MATCHES = 8;
const MIN_LEAD_OVER_NEXT_BASE = 2;
const YIELD_BYTES = 1024 * 1024;
const YIELD_PAIRS = 1 << 22;
export const MAX_POINTER_CHECK_ENTRIES = 1 << 18;
const MAX_POINTER_CHECK_PAIRS = 1 << 28;

export interface VectorTableCode {
  readonly tableOffset: number;
  readonly lowestHandler: number;
  readonly resetCode: number;
}

export interface ProgramExtent {
  readonly start: number;
  readonly examinedEnd: number;
  readonly end: number;
}

export interface FunctionPointerBase {
  readonly base: number;
  readonly examined: number;
  readonly atFunctionStart: number;
  readonly nextBestBase: number;
}

export type FunctionPointerCheck =
  | { readonly status: "placed"; readonly evidence: FunctionPointerBase }
  | { readonly status: "unsettled" }
  | { readonly status: "too-large" };

export const highestVectorTableBase = ({
  tableOffset,
  lowestHandler,
}: VectorTableCode): number =>
  lowestHandler - tableOffset - CORE_VECTOR_TABLE_BYTES;

const isThumbFunctionStart = (bytes: Buffer, offset: number): boolean => {
  const first = readUint16At(bytes, offset, true);
  if ((first & 0xff00) === 0xb500) return true;
  return (
    first === 0xe92d &&
    offset + 4 <= bytes.length &&
    (readUint16At(bytes, offset + 2, true) & 0xe000) === 0x4000
  );
};

const isBlank = (bytes: Buffer, offset: number): boolean => {
  if (offset + 4 > bytes.length) return false;
  const word = readUint32At(bytes, offset, true);
  return word === 0 || word === 0xffffffff;
};

const breathe = async (checkActive?: () => void): Promise<void> => {
  checkActive?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  checkActive?.();
};

interface ProgramPointers {
  readonly targets: ReadonlySet<number>;
  readonly functionStartsByStepOffset: readonly (readonly number[])[];
}

const readProgramPointers = async (
  bytes: Buffer,
  { start, examinedEnd }: ProgramExtent,
  bases: { readonly first: number; readonly last: number },
  checkActive?: () => void,
): Promise<ProgramPointers | undefined> => {
  const targets = new Set<number>();
  const functionStartsByStepOffset = Array.from(
    { length: BASE_STEP_BYTES },
    (): number[] => [],
  );
  let functionStarts = 0;
  for (let offset = start; offset + 2 <= examinedEnd; offset += 2) {
    if (offset % YIELD_BYTES === 0) await breathe(checkActive);
    if (isThumbFunctionStart(bytes, offset)) {
      functionStartsByStepOffset[offset % BASE_STEP_BYTES]?.push(offset);
      functionStarts += 1;
    }
    if (offset % 4 === 0 && offset + 4 <= examinedEnd) {
      const word = readUint32At(bytes, offset, true);
      if (
        word % 2 === 1 &&
        word > bases.first + start &&
        word < bases.last + examinedEnd
      )
        targets.add(word - 1);
    }
    if (
      targets.size > MAX_POINTER_CHECK_ENTRIES ||
      functionStarts > MAX_POINTER_CHECK_ENTRIES
    )
      return undefined;
  }
  return { targets, functionStartsByStepOffset };
};

export const checkBaseWithFunctionPointers = async (
  bytes: Buffer,
  code: VectorTableCode,
  extent: ProgramExtent,
  checkActive?: () => void,
): Promise<FunctionPointerCheck> => {
  const first =
    Math.max(
      0,
      Math.floor((code.resetCode - extent.end) / BASE_STEP_BYTES) + 1,
    ) * BASE_STEP_BYTES;
  const last = highestVectorTableBase(code);
  if (last < first) return { status: "unsettled" };
  const program = await readProgramPointers(
    bytes,
    extent,
    { first, last },
    checkActive,
  );
  if (program === undefined) return { status: "too-large" };
  const { targets, functionStartsByStepOffset } = program;
  const startsFor = (target: number): readonly number[] =>
    functionStartsByStepOffset[target % BASE_STEP_BYTES] ?? [];
  let pairs = 0;
  for (const target of targets) pairs += startsFor(target).length;
  if (pairs > MAX_POINTER_CHECK_PAIRS) return { status: "too-large" };

  const matches = new Uint32Array(
    Math.floor((last - first) / BASE_STEP_BYTES) + 1,
  );
  let untilYield = YIELD_PAIRS;
  for (const target of targets) {
    const starts = startsFor(target);
    untilYield -= starts.length;
    if (untilYield < 0) {
      await breathe(checkActive);
      untilYield = YIELD_PAIRS;
    }
    for (const start of starts) {
      const index = (target - start - first) / BASE_STEP_BYTES;
      if (index >= 0 && index < matches.length)
        matches[index] = (matches[index] ?? 0) + 1;
    }
  }
  let base = first;
  let atFunctionStart = 0;
  let nextBestBase = 0;
  for (const [index, count] of matches.entries()) {
    if (count > atFunctionStart) {
      nextBestBase = atFunctionStart;
      atFunctionStart = count;
      base = first + index * BASE_STEP_BYTES;
    } else if (count > nextBestBase) nextBestBase = count;
  }
  return atFunctionStart >= MIN_FUNCTION_START_MATCHES &&
    atFunctionStart >= nextBestBase * MIN_LEAD_OVER_NEXT_BASE &&
    !isBlank(bytes, code.resetCode - base)
    ? {
        status: "placed",
        evidence: {
          base,
          examined: targets.size,
          atFunctionStart,
          nextBestBase,
        },
      }
    : { status: "unsettled" };
};
