import { readUint16At, readUint32At } from "../binaryContainer.js";

const BASE_STEP_BYTES = 0x20;
const CORE_VECTOR_TABLE_BYTES = 64;
const REGION_BYTES = 0x100_0000;
const MIN_FUNCTION_START_MATCHES = 8;
const MIN_LEAD_OVER_NEXT_BASE = 2;
const MAX_PROGRAMS_PER_REGION = 8;
const MIN_DISTINCT_HANDLERS = 2;
const HANDLERS_ON_CODE_SHARE = 0.8;
const VECTOR_TABLE_ALIGNMENT_BYTES = 128;
const YIELD_BYTES = 1024 * 1024;
const YIELD_PAIRS = 1 << 22;
const YIELD_BASES = 1 << 20;
export const MAX_POINTER_CHECK_ENTRIES = 1 << 18;
const MAX_POINTER_CHECK_PAIRS = 1 << 28;

export interface VectorTableCode {
  readonly tableOffset: number;
  readonly resetCode: number;
  readonly handlers: readonly number[];
}

export interface ProgramBases {
  readonly examinedPointers: number;
  readonly ranked: readonly {
    readonly base: number;
    readonly atFunctionStart: number;
  }[];
  readonly standingOut: number;
}

export interface FunctionPointerEvidence {
  readonly base: number;
  readonly examined: number;
  readonly atFunctionStart: number;
  readonly bestOtherBase: number;
}

export const memoryRegion = (address: number): number => address >>> 24;

export const breathe = async (checkActive?: () => void): Promise<void> => {
  checkActive?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  checkActive?.();
};

const isPushWithReturnAddress = (first: number, second: number): boolean =>
  (first & 0xff00) === 0xb500 ||
  (first === 0xe92d && (second & 0xe000) === 0x4000);

const isHandlerStart = (first: number, second: number): boolean =>
  isPushWithReturnAddress(first, second) ||
  (first & 0xfe00) === 0xb400 ||
  (first & 0xff00) === 0xb000 ||
  (first & 0xff00) === 0xbe00 ||
  (first & 0xf800) === 0x4800 ||
  (first & 0xf800) === 0x2000 ||
  (first & 0xf800) === 0xe000 ||
  (first & 0xf800) === 0xf000 ||
  (first & 0xff00) === 0x4600 ||
  first === 0xf8df ||
  first === 0xf85f ||
  first === 0x4770 ||
  first === 0xb662 ||
  first === 0xb672 ||
  first === 0xbf00;

const halfwordAt = (bytes: Buffer, offset: number): number =>
  offset + 2 <= bytes.length ? readUint16At(bytes, offset, true) : 0;

export class ThumbProgramPointers {
  readonly #startsByStepOffset: readonly (readonly number[])[];
  readonly #targetsByRegion: ReadonlyMap<number, ReadonlySet<number>>;
  readonly #basesByRegion = new Map<number, ProgramBases | undefined>();
  #pairsLeft = MAX_POINTER_CHECK_PAIRS;

  private constructor(
    readonly bytes: Buffer,
    startsByStepOffset: readonly (readonly number[])[],
    targetsByRegion: ReadonlyMap<number, ReadonlySet<number>>,
  ) {
    this.#startsByStepOffset = startsByStepOffset;
    this.#targetsByRegion = targetsByRegion;
  }

  static async read(
    bytes: Buffer,
    regions: ReadonlySet<number>,
    checkActive?: () => void,
  ): Promise<ThumbProgramPointers | undefined> {
    const starts = Array.from({ length: BASE_STEP_BYTES }, (): number[] => []);
    const targets = new Map<number, Set<number>>();
    for (const region of regions) targets.set(region, new Set());
    let entries = 0;
    for (let offset = 0; offset + 2 <= bytes.length; offset += 2) {
      if (offset % YIELD_BYTES === 0) await breathe(checkActive);
      if (
        isPushWithReturnAddress(
          readUint16At(bytes, offset, true),
          halfwordAt(bytes, offset + 2),
        )
      ) {
        starts[offset % BASE_STEP_BYTES]?.push(offset);
        entries += 1;
      }
      if (offset % 4 === 0 && offset + 4 <= bytes.length) {
        const word = readUint32At(bytes, offset, true);
        const known =
          word % 2 === 1 ? targets.get(memoryRegion(word)) : undefined;
        if (known !== undefined && !known.has(word - 1)) {
          known.add(word - 1);
          entries += 1;
        }
      }
      if (entries > MAX_POINTER_CHECK_ENTRIES) return undefined;
    }
    return new ThumbProgramPointers(bytes, starts, targets);
  }

  async basesIn(
    region: number,
    checkActive?: () => void,
  ): Promise<ProgramBases | undefined> {
    if (!this.#basesByRegion.has(region))
      this.#basesByRegion.set(
        region,
        await this.#countBases(region, checkActive),
      );
    return this.#basesByRegion.get(region);
  }

  async #countBases(
    region: number,
    checkActive?: () => void,
  ): Promise<ProgramBases | undefined> {
    const targets = this.#targetsByRegion.get(region) ?? new Set<number>();
    const startsFor = (target: number): readonly number[] =>
      this.#startsByStepOffset[target % BASE_STEP_BYTES] ?? [];
    let pairs = 0;
    for (const target of targets) pairs += startsFor(target).length;
    if (pairs > this.#pairsLeft) return undefined;
    this.#pairsLeft -= pairs;

    const first =
      Math.floor(
        Math.max(0, region * REGION_BYTES - this.bytes.length) /
          BASE_STEP_BYTES,
      ) * BASE_STEP_BYTES;
    const matches = new Uint32Array(
      Math.ceil(((region + 1) * REGION_BYTES - first) / BASE_STEP_BYTES),
    );
    let untilYield = 0;
    for (const target of targets) {
      const starts = startsFor(target);
      untilYield -= starts.length;
      if (untilYield < 0) {
        await breathe(checkActive);
        untilYield = YIELD_PAIRS;
      }
      for (const start of starts) {
        const index = (target - start - first) / BASE_STEP_BYTES;
        if (index >= 0) matches[index] = (matches[index] ?? 0) + 1;
      }
    }

    const ranked: { base: number; atFunctionStart: number }[] = [];
    for (const [index, atFunctionStart] of matches.entries()) {
      if (index % YIELD_BASES === 0) await breathe(checkActive);
      const last = ranked[MAX_PROGRAMS_PER_REGION];
      if (
        atFunctionStart === 0 ||
        (last !== undefined && atFunctionStart <= last.atFunctionStart)
      )
        continue;
      ranked.push({ base: first + index * BASE_STEP_BYTES, atFunctionStart });
      ranked.sort((a, b) => b.atFunctionStart - a.atFunctionStart);
      if (ranked.length > MAX_PROGRAMS_PER_REGION + 1) ranked.pop();
    }
    const nextAfter = (index: number): number =>
      ranked[index + 1]?.atFunctionStart ?? 0;
    const lastProgram = ranked.findLastIndex(
      ({ atFunctionStart }, index) =>
        index < MAX_PROGRAMS_PER_REGION &&
        atFunctionStart >= MIN_FUNCTION_START_MATCHES &&
        atFunctionStart >= nextAfter(index) * MIN_LEAD_OVER_NEXT_BASE,
    );
    return {
      examinedPointers: targets.size,
      ranked,
      standingOut: lastProgram + 1,
    };
  }
}

const isHandlerAt = (bytes: Buffer, offset: number): boolean =>
  isHandlerStart(halfwordAt(bytes, offset), halfwordAt(bytes, offset + 2));

const handlersLandOnCode = (
  bytes: Buffer,
  { tableOffset, resetCode, handlers }: VectorTableCode,
  base: number,
): boolean => {
  if (handlers.length < MIN_DISTINCT_HANDLERS) return false;
  const afterTable = base + tableOffset + CORE_VECTOR_TABLE_BYTES;
  if (resetCode < afterTable || !isHandlerAt(bytes, resetCode - base))
    return false;
  const onCode = handlers.filter(
    (handler) => handler >= afterTable && isHandlerAt(bytes, handler - base),
  ).length;
  return onCode >= handlers.length * HANDLERS_ON_CODE_SHARE;
};

const resetIsInOwnProgram = (
  bytes: Buffer,
  table: VectorTableCode,
  base: number,
  others: readonly VectorTableCode[],
): boolean =>
  !others.some(
    (other) =>
      other.tableOffset > table.tableOffset &&
      other.tableOffset < table.resetCode - base &&
      (base + other.tableOffset) % VECTOR_TABLE_ALIGNMENT_BYTES === 0 &&
      (other.resetCode === table.resetCode ||
        handlersLandOnCode(bytes, other, base)),
  );

const canHoldVectorTable = (
  address: number,
  table: VectorTableCode,
  others: readonly VectorTableCode[],
): boolean =>
  memoryRegion(address) === memoryRegion(table.resetCode) &&
  (address % VECTOR_TABLE_ALIGNMENT_BYTES === 0 || others.length === 0);

export const placeByFunctionPointers = (
  bytes: Buffer,
  table: VectorTableCode,
  bases: ProgramBases,
  others: readonly VectorTableCode[],
): FunctionPointerEvidence | undefined => {
  const fitting = bases.ranked.filter(
    ({ base }, index) =>
      index < bases.standingOut &&
      canHoldVectorTable(base + table.tableOffset, table, others) &&
      handlersLandOnCode(bytes, table, base) &&
      resetIsInOwnProgram(bytes, table, base, others),
  );
  const [only] = fitting;
  if (only === undefined || fitting.length > 1) return undefined;
  const best = bases.ranked[0];
  const rival = best?.base === only.base ? bases.ranked[1] : best;
  return {
    base: only.base,
    examined: bases.examinedPointers,
    atFunctionStart: only.atFunctionStart,
    bestOtherBase: rival?.atFunctionStart ?? 0,
  };
};
