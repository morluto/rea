import { readUint16At, readUint32At } from "../binaryContainer.js";

const BASE_STEP_BYTES = 0x20;
const STEP_HALFWORDS = BASE_STEP_BYTES / 2;
const CORE_VECTOR_TABLE_BYTES = 64;
const REGION_BYTES = 0x100_0000;
const BITS_PER_WORD = 32;
const REGION_BITMAP_WORDS = REGION_BYTES / 2 / BITS_PER_WORD;
const MIN_FUNCTION_START_MATCHES = 8;
const MIN_LEAD_OVER_NEXT_BASE = 2;
const MAX_PROGRAMS_PER_REGION = 8;
const MIN_DISTINCT_HANDLERS = 2;
const HANDLERS_ON_CODE_SHARE = 0.8;
const VECTOR_TABLE_ALIGNMENT_BYTES = 128;
export const VECTOR_TABLE_STEP_BYTES = 32;
const YIELD_BYTES = 1024 * 1024;
const YIELD_PAIRS = 1 << 22;
const YIELD_BASES = 1 << 20;
const YIELD_HANDLERS = 1 << 16;

export interface VectorTableCode {
  readonly tableOffset: number;
  readonly resetCode: number;
  readonly handlers: readonly number[];
}

export interface FunctionPointerEvidence {
  readonly base: number;
  readonly examined: number;
  readonly atFunctionStart: number;
  readonly bestOtherBase: number;
}

interface ProgramAtBase {
  readonly evidence: FunctionPointerEvidence;
  readonly functionOffsets: readonly number[];
  readonly matchesByChance: number;
}

export interface PointerCheck {
  readonly programsByRegion: ReadonlyMap<number, readonly ProgramAtBase[]>;
  readonly comparisonsNeeded: number;
}

export const memoryRegion = (address: number): number => address >>> 24;

export const breathe = async (checkActive?: () => void): Promise<void> => {
  checkActive?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  checkActive?.();
};

export const isCortexMSramPointer = (sp: number): boolean =>
  (sp & 3) === 0 &&
  ((sp >= 0x20000100 && sp <= 0x40000000) ||
    (sp >= 0x10000100 && sp <= 0x10040000));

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

const forEachFunctionStart = async (
  bytes: Buffer,
  visit: (offset: number) => void,
  checkActive?: () => void,
): Promise<void> => {
  for (let offset = 0; offset + 2 <= bytes.length; offset += 2) {
    if (offset % YIELD_BYTES === 0) await breathe(checkActive);
    if (
      isPushWithReturnAddress(
        readUint16At(bytes, offset, true),
        halfwordAt(bytes, offset + 2),
      )
    )
      visit(offset);
  }
};

const stepClass = (address: number): number =>
  (address % BASE_STEP_BYTES) >>> 1;

const readFunctionStarts = async (
  bytes: Buffer,
  checkActive?: () => void,
): Promise<readonly Uint32Array[]> => {
  const counts = new Uint32Array(STEP_HALFWORDS);
  await forEachFunctionStart(
    bytes,
    (offset) => {
      const at = stepClass(offset);
      counts[at] = (counts[at] ?? 0) + 1;
    },
    checkActive,
  );
  const starts = Array.from(counts, (count) => new Uint32Array(count));
  counts.fill(0);
  await forEachFunctionStart(
    bytes,
    (offset) => {
      const at = stepClass(offset);
      const next = counts[at] ?? 0;
      const sameClass = starts[at];
      if (sameClass !== undefined) sameClass[next] = offset;
      counts[at] = next + 1;
    },
    checkActive,
  );
  return starts;
};

class RegionPointers {
  readonly #seen = new Uint32Array(REGION_BITMAP_WORDS);
  readonly #countByStepClass = new Uint32Array(STEP_HALFWORDS);

  add(target: number): void {
    const halfword = (target % REGION_BYTES) >>> 1;
    const index = Math.floor(halfword / BITS_PER_WORD);
    const bit = (1 << (halfword % BITS_PER_WORD)) >>> 0;
    const known = this.#seen[index] ?? 0;
    if ((known & bit) !== 0) return;
    this.#seen[index] = known | bit;
    const at = stepClass(target);
    this.#countByStepClass[at] = (this.#countByStepClass[at] ?? 0) + 1;
  }

  get count(): number {
    return this.#countByStepClass.reduce((sum, count) => sum + count, 0);
  }

  comparisonsWith(starts: readonly Uint32Array[]): number {
    return starts.reduce(
      (sum, { length }, at) => sum + length * (this.#countByStepClass[at] ?? 0),
      0,
    );
  }

  *offsetsInRegion(): Generator<number> {
    for (const [index, word] of this.#seen.entries())
      for (let left = word; left !== 0; left = (left & (left - 1)) >>> 0)
        yield (index * BITS_PER_WORD + 31 - Math.clz32(left & -left)) * 2;
  }
}

const readPointers = async (
  bytes: Buffer,
  regions: ReadonlySet<number>,
  checkActive?: () => void,
): Promise<ReadonlyMap<number, RegionPointers>> => {
  const pointers = new Map(
    [...regions].map((region) => [region, new RegionPointers()] as const),
  );
  for (let offset = 0; offset + 4 <= bytes.length; offset += 4) {
    if (offset % YIELD_BYTES === 0) await breathe(checkActive);
    const word = readUint32At(bytes, offset, true);
    if (word % 2 === 1) pointers.get(memoryRegion(word))?.add(word - 1);
  }
  return pointers;
};

const functionOffsetsAt = (
  bytes: Buffer,
  pointers: RegionPointers,
  regionOffset: number,
): readonly number[] => {
  const offsets: number[] = [];
  for (const offsetInRegion of pointers.offsetsInRegion()) {
    const offset = regionOffset + offsetInRegion;
    if (
      offset >= 0 &&
      isPushWithReturnAddress(
        halfwordAt(bytes, offset),
        halfwordAt(bytes, offset + 2),
      )
    )
      offsets.push(offset);
  }
  return offsets;
};

const standsOut = (matches: number, others: number): boolean =>
  matches >= MIN_FUNCTION_START_MATCHES &&
  matches >= others * MIN_LEAD_OVER_NEXT_BASE;

const findPrograms = async (
  bytes: Buffer,
  region: number,
  pointers: RegionPointers,
  startsByStepClass: readonly Uint32Array[],
  checkActive?: () => void,
): Promise<readonly ProgramAtBase[]> => {
  const regionStart = region * REGION_BYTES;
  const first =
    Math.floor(Math.max(0, regionStart - bytes.length) / BASE_STEP_BYTES) *
    BASE_STEP_BYTES;
  const matches = new Uint32Array(
    Math.ceil((regionStart + REGION_BYTES - first) / BASE_STEP_BYTES),
  );
  let untilYield = 0;
  for (const offsetInRegion of pointers.offsetsInRegion()) {
    const target = regionStart + offsetInRegion;
    const starts = startsByStepClass[stepClass(target)] ?? [];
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
  const programs = ranked.slice(
    0,
    ranked.findLastIndex(
      ({ atFunctionStart }, index) =>
        index < MAX_PROGRAMS_PER_REGION &&
        standsOut(atFunctionStart, ranked[index + 1]?.atFunctionStart ?? 0),
    ) + 1,
  );
  return programs.map(({ base, atFunctionStart }, index) => ({
    evidence: {
      base,
      examined: pointers.count,
      atFunctionStart,
      bestOtherBase: ranked[index === 0 ? 1 : 0]?.atFunctionStart ?? 0,
    },
    functionOffsets: functionOffsetsAt(bytes, pointers, regionStart - base),
    matchesByChance: ranked[programs.length]?.atFunctionStart ?? 0,
  }));
};

export const checkFunctionPointers = async (
  bytes: Buffer,
  regions: ReadonlySet<number>,
  maxComparisons: number,
  checkActive?: () => void,
): Promise<PointerCheck> => {
  const programsByRegion = new Map<number, readonly ProgramAtBase[]>();
  if (regions.size === 0) return { programsByRegion, comparisonsNeeded: 0 };
  const starts = await readFunctionStarts(bytes, checkActive);
  const cheapestFirst = [...(await readPointers(bytes, regions, checkActive))]
    .map(([region, pointers]) => ({
      region,
      pointers,
      comparisons: pointers.comparisonsWith(starts),
    }))
    .sort((a, b) => a.comparisons - b.comparisons);
  let comparisonsNeeded = 0;
  for (const { region, pointers, comparisons } of cheapestFirst) {
    comparisonsNeeded += comparisons;
    if (comparisonsNeeded > maxComparisons) continue;
    programsByRegion.set(
      region,
      await findPrograms(bytes, region, pointers, starts, checkActive),
    );
  }
  return { programsByRegion, comparisonsNeeded };
};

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

const readResetClaims = async (
  bytes: Buffer,
  tables: readonly VectorTableCode[],
  checkActive?: () => void,
): Promise<ReadonlyMap<number, readonly number[]>> => {
  const claims = new Map<number, number[]>(
    tables.map(({ resetCode }) => [resetCode, []]),
  );
  for (
    let offset = 0;
    offset + 8 <= bytes.length;
    offset += VECTOR_TABLE_STEP_BYTES
  ) {
    if (offset % YIELD_BYTES === 0) await breathe(checkActive);
    if (!isCortexMSramPointer(readUint32At(bytes, offset, true))) continue;
    const reset = readUint32At(bytes, offset + 4, true);
    if (reset % 2 === 1) claims.get(reset - 1)?.push(offset);
  }
  return claims;
};

const indexAfter = (offsets: readonly number[], offset: number): number => {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((offsets[middle] ?? 0) > offset) high = middle;
    else low = middle + 1;
  }
  return low;
};

const ownsReset = (
  { evidence, functionOffsets, matchesByChance }: ProgramAtBase,
  { tableOffset, resetCode }: VectorTableCode,
  nextClaim: number,
): boolean =>
  nextClaim >= resetCode - evidence.base ||
  standsOut(
    indexAfter(functionOffsets, nextClaim) -
      indexAfter(functionOffsets, tableOffset),
    matchesByChance,
  );

export const placeVectorTables = async (
  bytes: Buffer,
  tables: readonly VectorTableCode[],
  { programsByRegion }: PointerCheck,
  checkActive?: () => void,
): Promise<ReadonlyMap<number, FunctionPointerEvidence>> => {
  const resetClaims = await readResetClaims(bytes, tables, checkActive);
  const canHoldTable = (address: number, resetCode: number): boolean =>
    memoryRegion(address) === memoryRegion(resetCode) &&
    (address % VECTOR_TABLE_ALIGNMENT_BYTES === 0 || tables.length === 1);
  const fitting = new Map<number, FunctionPointerEvidence[]>();
  let untilYield = 0;
  for (const [region, programs] of programsByRegion) {
    const inRegion = tables.filter(
      ({ resetCode }) => memoryRegion(resetCode) === region,
    );
    for (const program of programs) {
      const { evidence } = program;
      const onCode: VectorTableCode[] = [];
      for (const table of inRegion) {
        untilYield -= table.handlers.length;
        if (untilYield < 0) {
          await breathe(checkActive);
          untilYield = YIELD_HANDLERS;
        }
        if (handlersLandOnCode(bytes, table, evidence.base)) onCode.push(table);
      }
      for (const [at, table] of onCode.entries()) {
        const { tableOffset, resetCode } = table;
        const sameReset = resetClaims.get(resetCode) ?? [];
        const nextClaim = Math.min(
          onCode[at + 1]?.tableOffset ?? Infinity,
          sameReset[indexAfter(sameReset, tableOffset)] ?? Infinity,
        );
        if (
          canHoldTable(evidence.base + tableOffset, resetCode) &&
          ownsReset(program, table, nextClaim)
        )
          fitting.set(tableOffset, [
            ...(fitting.get(tableOffset) ?? []),
            evidence,
          ]);
      }
    }
  }
  return new Map(
    [...fitting].flatMap(([tableOffset, [only, ...others]]) =>
      only === undefined || others.length > 0
        ? []
        : [[tableOffset, only] as const],
    ),
  );
};
