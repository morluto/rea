import { setImmediate } from "node:timers/promises";

import { BinaryResourceFailure } from "../../domain/binaryContainer.js";
import { Budget } from "../../domain/budget.js";
import {
  alignDown,
  alignUp,
  DIGIT_TOKENS,
  expandName,
  FIRST_DIGIT_TOKEN,
  KALLSYMS_FORMAT,
  MAX_ENTRY_BYTES,
  MAX_NAMES_REGION_BYTES,
  MAX_TOKEN_LENGTH_SEARCH,
  MAX_TOKEN_TABLE_BYTES,
  readEntryLength,
  readerFor,
  storedKernelName,
  storedNameBytes,
  SYMBOLS_PER_MARKER,
  TOKEN_COUNT,
  type ByteOrder,
} from "../../domain/kernel/kallsymsTables.js";
import {
  KERNEL_SYMBOLS_LIMITATIONS,
  type InspectKernelSymbolsInput,
  type KernelSymbol,
  type KernelSymbols,
} from "../../domain/native/kernelSymbols.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import {
  assertArtifactReadActive,
  readAdmittedRange,
  type StableArtifactHandle,
} from "../../resources/index.js";

export const KERNEL_TEXT_LIMIT = "max_text_bytes";
const SCAN_CHUNK_BYTES = 4_194_304;
const MARKER_BLOCK_BYTES = 65_536;
const MAX_MARKERS = 1 << 20;
const MAX_FULL_WALKS = 16;
const CANDIDATES_PER_YIELD = 1_024;
const REPORTED_TOKEN_TABLES = 2;
export const KERNEL_NAMES_REGION_LIMIT = "kallsyms_names_region_bytes";
const READ_FORMAT = "kallsyms";

interface TokenTableFound {
  readonly start: number;
  readonly end: number;
  readonly tokens: Buffer[];
  readonly indexOffset: number;
  readonly order: ByteOrder;
  readonly alignment: 4 | 8;
}

const tokenOffsets = (tokens: readonly Buffer[]): number[] => {
  const offsets: number[] = [];
  let cursor = 0;
  for (const token of tokens) {
    offsets.push(cursor);
    cursor += token.length + 1;
  }
  return offsets;
};

const matchesIndex = (
  index: Buffer,
  offsets: readonly number[],
  order: ByteOrder,
): boolean => {
  const reader = readerFor(index, order);
  return offsets.every((offset, id) => reader.u16(id * 2) === offset);
};

const tryTokenTable = async (
  handle: StableArtifactHandle,
  digitPosition: number,
): Promise<TokenTableFound[]> => {
  const from = Math.max(0, digitPosition - MAX_TOKEN_TABLE_BYTES);
  const to = Math.min(handle.size, digitPosition + MAX_TOKEN_TABLE_BYTES);
  const region = await readAdmittedRange(READ_FORMAT, handle, from, to - from);
  const digit = digitPosition - from;
  const forward: Buffer[] = [];
  let cursor = digit;
  for (let id = FIRST_DIGIT_TOKEN; id < TOKEN_COUNT; id += 1) {
    const nul = region.indexOf(0, cursor);
    if (nul === -1) return [];
    forward.push(region.subarray(cursor, nul));
    cursor = nul + 1;
  }
  const end = cursor;
  const backward: Buffer[] = [];
  let terminator = digit - 1;
  for (let id = FIRST_DIGIT_TOKEN - 1; id >= 1; id -= 1) {
    if (terminator < 0 || region[terminator] !== 0) return [];
    const previous = region.lastIndexOf(0, terminator - 1);
    if (previous === -1 && terminator === 0) return [];
    backward.unshift(region.subarray(previous + 1, terminator));
    terminator = previous;
  }
  if (terminator < 0 || region[terminator] !== 0) return [];
  const indexes: {
    readonly alignment: 4 | 8;
    readonly indexOffset: number;
    readonly index: Buffer;
  }[] = [];
  for (const alignment of [8, 4] as const) {
    const indexOffset = alignUp(from + end, alignment);
    if (indexOffset + TOKEN_COUNT * 2 > handle.size) continue;
    indexes.push({
      alignment,
      indexOffset,
      index: await readAdmittedRange(
        READ_FORMAT,
        handle,
        indexOffset,
        TOKEN_COUNT * 2,
      ),
    });
  }
  for (let length = 0; length <= MAX_TOKEN_LENGTH_SEARCH; length += 1) {
    const start = terminator - length;
    if (start < 0) break;
    if (length > 0 && region.subarray(start, terminator).includes(0)) break;
    const tokens = [
      region.subarray(start, terminator),
      ...backward,
      ...forward,
    ];
    const offsets = tokenOffsets(tokens);
    if (offsets[1] !== length + 1) continue;
    const variants: TokenTableFound[] = [];
    for (const { alignment, indexOffset, index } of indexes) {
      for (const order of ["little", "big"] as const)
        if (matchesIndex(index, offsets, order))
          variants.push({
            start: from + start,
            end: from + end,
            tokens,
            indexOffset,
            order,
            alignment,
          });
    }
    if (variants.length === 0) continue;
    const retained = tokens.map((token) => Buffer.from(token));
    return variants.map((variant) => ({ ...variant, tokens: retained }));
  }
  return [];
};

const findTokenTables = async (
  handle: StableArtifactHandle,
  signal: AbortSignal | undefined,
): Promise<TokenTableFound[][]> => {
  const found: TokenTableFound[][] = [];
  const overlap = DIGIT_TOKENS.length - 1;
  for (
    let offset = 0;
    offset < handle.size && found.length < REPORTED_TOKEN_TABLES;
  ) {
    assertArtifactReadActive(signal);
    const size = Math.min(SCAN_CHUNK_BYTES + overlap, handle.size - offset);
    const chunk = await readAdmittedRange(READ_FORMAT, handle, offset, size);
    for (
      let at = chunk.indexOf(DIGIT_TOKENS);
      at !== -1;
      at = chunk.indexOf(DIGIT_TOKENS, at + 1)
    ) {
      if (at >= SCAN_CHUNK_BYTES || found.length >= REPORTED_TOKEN_TABLES)
        break;
      const table = await tryTokenTable(handle, offset + at);
      if (table.length > 0) found.push(table);
    }
    offset += SCAN_CHUNK_BYTES;
    await setImmediate();
  }
  return found;
};

const inconsistent = (message: string, offset: number) =>
  malformedInput(KALLSYMS_FORMAT, message, { offset, field: "kallsyms" });

const readMarkers = async (
  handle: StableArtifactHandle,
  table: TokenTableFound,
): Promise<{ readonly start: number; readonly values: number[] }[]> => {
  const candidates: { readonly start: number; readonly values: number[] }[] =
    [];
  const reader = (bytes: Buffer) => readerFor(bytes, table.order);
  for (const pad of [0, 4]) {
    if (pad >= table.alignment && pad !== 0) continue;
    const end = table.start - pad;
    if (end < 4) continue;
    const values: number[] = [];
    let position = end;
    while (position >= 4 && values.length < MAX_MARKERS) {
      const size = Math.min(MARKER_BLOCK_BYTES, position);
      const block = await readAdmittedRange(
        READ_FORMAT,
        handle,
        position - size,
        size,
      );
      const view = reader(block);
      let done = false;
      for (let at = size - 4; at >= 0; at -= 4) {
        const value = view.u32(at);
        const next = values[values.length - 1];
        if (next !== undefined && value >= next) {
          done = true;
          break;
        }
        values.push(value);
        if (value === 0) {
          done = true;
          break;
        }
      }
      if (done) break;
      position -= size;
    }
    values.reverse();
    if (values[0] === 0)
      candidates.push({ start: end - values.length * 4, values });
  }
  if (candidates.length > 0) return candidates;
  throw inconsistent(
    `No marker table ending at the kallsyms token table at offset ${String(table.start)} starts with a zero and increases`,
    table.start,
  );
};

interface Names {
  readonly start: number;
  readonly end: number;
  readonly count: number;
  readonly bytes: Buffer;
}

const walkNames = (
  bytes: Buffer,
  start: number,
  limit: number,
  count: number,
  markers: readonly number[],
): number | null => {
  let cursor = start;
  for (let symbol = 0; symbol < count; symbol += 1) {
    if (symbol % SYMBOLS_PER_MARKER === 0) {
      if (cursor - start !== markers[symbol / SYMBOLS_PER_MARKER]) return null;
    }
    const header = readEntryLength(bytes, cursor);
    if (header === null || header.length === 0) return null;
    cursor += header.header + header.length;
    if (cursor > limit) return null;
  }
  return cursor;
};

const locateNames = async (
  handle: StableArtifactHandle,
  table: TokenTableFound,
  markers: { readonly start: number; readonly values: number[] },
  signal: AbortSignal | undefined,
): Promise<Names & { readonly numSymsOffset: number }> => {
  const { alignment, order } = table;
  const last = markers.values[markers.values.length - 1] ?? 0;
  const high = markers.start - last - 2;
  const low = Math.max(
    alignment,
    markers.start - last - SYMBOLS_PER_MARKER * MAX_ENTRY_BYTES - alignment,
  );
  const size = markers.start - (low - alignment);
  if (size > MAX_NAMES_REGION_BYTES)
    throw new BinaryResourceFailure(
      "structure",
      MAX_NAMES_REGION_BYTES,
      `The kallsyms names region would span ${String(size)} bytes, above the ${String(MAX_NAMES_REGION_BYTES)}-byte limit`,
      KERNEL_NAMES_REGION_LIMIT,
      "bytes",
      size,
    );
  const base = low - alignment;
  const region = await readAdmittedRange(READ_FORMAT, handle, base, size);
  const view = readerFor(region, order);
  const minimum = (markers.values.length - 1) * SYMBOLS_PER_MARKER;
  const hits: (Names & { numSymsOffset: number })[] = [];
  let candidates = 0;
  let fullWalks = 0;
  for (
    let start = alignDown(high, alignment);
    start >= low;
    start -= alignment
  ) {
    candidates += 1;
    if (candidates % CANDIDATES_PER_YIELD === 0) {
      await setImmediate();
      assertArtifactReadActive(signal);
    }
    const numSymsAt = start - alignment - base;
    if (numSymsAt < 0) break;
    const count = view.u32(numSymsAt);
    if (count <= minimum || count > markers.values.length * SYMBOLS_PER_MARKER)
      continue;
    const padding = region.subarray(numSymsAt + 4, start - base);
    if (padding.some((byte) => byte !== 0)) continue;
    const tail = walkNames(
      region,
      start - base + last,
      markers.start - base,
      count - minimum,
      [0],
    );
    if (tail === null || alignUp(base + tail, alignment) !== markers.start)
      continue;
    fullWalks += 1;
    if (fullWalks > MAX_FULL_WALKS)
      throw inconsistent(
        `More than ${String(MAX_FULL_WALKS)} num_syms placements agree with the last kallsyms marker block`,
        markers.start,
      );
    await setImmediate();
    assertArtifactReadActive(signal);
    const end = walkNames(
      region,
      start - base,
      markers.start - base,
      count,
      markers.values,
    );
    if (end === null) continue;
    const stop = base + end;
    if (alignUp(stop, alignment) !== markers.start) continue;
    if (region.subarray(end, markers.start - base).some((byte) => byte !== 0))
      continue;
    hits.push({
      start,
      end: stop,
      count,
      bytes: region.subarray(start - base, end),
      numSymsOffset: start - alignment,
    });
  }
  const [only, ...rest] = hits;
  if (only === undefined)
    throw inconsistent(
      `The kallsyms marker table at offset ${String(markers.start)} has no num_syms and names that agree with its ${String(markers.values.length)} markers; kernels before Linux 5.10 wrote pointer-sized markers and are not recognised`,
      markers.start,
    );
  if (rest.length > 0)
    throw inconsistent(
      `The kallsyms names before offset ${String(markers.start)} are ambiguous: ${String(hits.length)} placements agree with the markers`,
      markers.start,
    );
  return only;
};

const locateVariants = async (
  handle: StableArtifactHandle,
  variants: readonly TokenTableFound[],
  signal: AbortSignal | undefined,
) => {
  let failure: ParseFailureError | undefined;
  const located = [];
  const remember = (cause: unknown): void => {
    if (!(cause instanceof ParseFailureError)) throw cause;
    failure ??= cause;
  };
  for (const table of variants)
    try {
      for (const markers of await readMarkers(handle, table))
        try {
          located.push({
            table,
            markers,
            names: await locateNames(handle, table, markers, signal),
          });
        } catch (cause) {
          remember(cause);
        }
    } catch (cause) {
      remember(cause);
    }
  const [only, ...rest] = located;
  if (only === undefined) throw failure;
  if (rest.length > 0)
    throw inconsistent(
      "The kallsyms tables agree with more than one pointer width and byte order",
      only.table.start,
    );
  return only;
};

const expandedLength = (entry: Buffer, tokens: readonly Buffer[]): number =>
  entry.reduce((total, id) => total + (tokens[id]?.length ?? 0), 0);

const nameBudgetExceeded = (
  input: InspectKernelSymbolsInput,
  atLeast: number,
) =>
  new BinaryResourceFailure(
    "structure",
    input.max_text_bytes,
    `The selected symbol names need at least ${String(atLeast)} bytes, above max_text_bytes (${String(input.max_text_bytes)})`,
    KERNEL_TEXT_LIMIT,
    "bytes",
    atLeast,
  );

const decodePage = (
  names: Names,
  tokens: readonly Buffer[],
  markers: readonly number[],
  input: InspectKernelSymbolsInput,
): KernelSymbol[] => {
  const budget = new Budget(input.max_text_bytes);
  const rows: KernelSymbol[] = [];
  if (input.limit === 0 || input.offset >= names.count) return rows;
  let symbol =
    Math.floor(input.offset / SYMBOLS_PER_MARKER) * SYMBOLS_PER_MARKER;
  let cursor = markers[symbol / SYMBOLS_PER_MARKER] ?? 0;
  while (symbol < names.count && rows.length < input.limit) {
    const header = readEntryLength(names.bytes, cursor);
    if (header === null) break;
    const entry = names.bytes.subarray(
      cursor + header.header,
      cursor + header.header + header.length,
    );
    cursor += header.header + header.length;
    if (symbol >= input.offset) {
      const nameBytes = expandedLength(entry, tokens) - 1;
      if (nameBytes > budget.remaining)
        throw nameBudgetExceeded(input, budget.used + nameBytes);
      const expanded = expandName(entry, tokens);
      const name = expanded.subarray(1);
      if (budget.chargeOverCommitting(storedNameBytes(name)) > 0)
        throw nameBudgetExceeded(input, budget.used);
      rows.push({
        index: symbol,
        type:
          expanded.length > 0 ? String.fromCharCode(expanded[0] ?? 63) : "?",
        name: storedKernelName(name),
      });
    }
    symbol += 1;
  }
  return rows;
};

export const parseKernelSymbolsFromHandle = async (
  handle: StableArtifactHandle,
  artifact: KernelSymbols["artifact"],
  input: InspectKernelSymbolsInput,
  signal?: AbortSignal,
): Promise<KernelSymbols> => {
  const tables = await findTokenTables(handle, signal);
  const page = (total: number, returned: number) => ({
    offset: input.offset,
    limit: input.limit,
    returned,
    total,
    next_offset:
      input.offset + returned < total ? input.offset + returned : null,
  });
  const [variants, ...others] = tables;
  if (variants === undefined)
    return {
      artifact,
      format: "kallsyms",
      status: "not_found",
      layout: null,
      tables: null,
      coverage: { symbols: { status: "partial", total: 0 } },
      page: page(0, 0),
      symbols: [],
      limitations: [KERNEL_SYMBOLS_LIMITATIONS.notFound],
    };
  if (others.length > 0)
    throw inconsistent(
      `At least ${String(tables.length)} kallsyms token tables were found, at offsets ${tables.map(([found]) => String(found?.start)).join(", ")}; one image is expected to carry one`,
      variants[0]?.start ?? 0,
    );
  assertArtifactReadActive(signal);
  const located = await locateVariants(handle, variants, signal);
  const { table, markers, names } = located;
  const rows = decodePage(names, table.tokens, markers.values, input);
  assertArtifactReadActive(signal);
  return {
    artifact,
    format: "kallsyms",
    status: "located",
    layout: {
      byte_order: table.order,
      alignment_bytes: table.alignment,
      pointer_width: table.alignment === 8 ? 64 : 32,
      evidence: [
        `kallsyms_token_index at offset ${String(table.indexOffset)} equals the offsets of the 256 tokens read as ${table.order}-endian 16-bit values`,
        `${String(markers.values.length)} markers start at zero, increase, and match the walked names of ${String(names.count)} symbols`,
        `num_syms and the names are separated by the ${String(table.alignment)}-byte alignment of a kernel built with ${String(table.alignment * 8)}-bit pointers`,
      ],
    },
    tables: {
      num_syms: { offset: names.numSymsOffset, value: names.count },
      names: { offset: names.start, bytes: names.end - names.start },
      markers: { offset: markers.start, count: markers.values.length },
      token_table: { offset: table.start, bytes: table.end - table.start },
      token_index: { offset: table.indexOffset },
    },
    coverage: { symbols: { status: "complete", total: names.count } },
    page: page(names.count, rows.length),
    symbols: rows,
    limitations: [
      KERNEL_SYMBOLS_LIMITATIONS.addresses,
      KERNEL_SYMBOLS_LIMITATIONS.layout,
    ],
  };
};
