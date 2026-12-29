import {
  BinaryResourceFailure,
  type BinaryReader,
} from "../../domain/binaryContainer.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  MACHO_UNWIND_PAGE_ISSUES as PAGE_ISSUES,
  type InspectMachoUnwindRangesInput,
  type MachoUnwindFunction,
  type MachoUnwindPage,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import {
  classifyUnwindFunction,
  describeUnwindFunction,
  selectsUnwindFunction,
  type UnwindFunctionContext,
  type UnwindFunctionPlacement,
} from "./MachoUnwindFunctions.js";
import {
  readUnwindIndexEntry,
  readUnwindLsdaEntry,
  unwindHeaderExtents,
  unwindLsdaSlice,
  type UnwindIndexEntry,
  type UnwindInfoHeader,
} from "./MachoUnwindInfo.js";
import {
  readUnwindEntry,
  readUnwindPage,
  unwindPageArraysOverlap,
  unwindPageExtent,
  type UnwindPage,
  type UnwindPageLayout,
} from "./MachoUnwindPages.js";
import { yieldDue, yieldToCaller } from "./MachoUnwindYield.js";

export const MACHO_UNWIND_ENTRY_LIMIT = "entries";

type PageIssue = MachoUnwindPage["issues"][number];

const pageIssueBit = (issue: PageIssue): number =>
  1 << PAGE_ISSUES.indexOf(issue);

export interface UnwindTable {
  readonly section: BinaryReader;
  readonly header: UnwindInfoHeader;
}

const decodedPage = (page: UnwindPage | null): UnwindPageLayout | null =>
  page?.kind === "regular" || page?.kind === "compressed" ? page : null;

interface PageScan {
  readonly functions: number;
  readonly issues: Uint8Array;
  readonly overlappingHeaderArrays: number;
}

const indexEntryAt = (
  { section, header }: UnwindTable,
  at: number,
): UnwindIndexEntry => readUnwindIndexEntry(section, header.index, at);

const sortCooperatively = async (
  order: Uint32Array,
  compare: (left: number, right: number) => number,
  signal: AbortSignal | undefined,
): Promise<Uint32Array> => {
  let source: Uint32Array = order;
  let target: Uint32Array = new Uint32Array(order.length);
  let processed = 0;
  for (let width = 1; width < order.length; width *= 2) {
    for (let low = 0; low < order.length; low += width * 2) {
      const middle = Math.min(low + width, order.length);
      const high = Math.min(low + width * 2, order.length);
      let left = low;
      let right = middle;
      for (let at = low; at < high; at += 1) {
        processed += 1;
        if (yieldDue(processed)) await yieldToCaller(signal);
        target[at] =
          right >= high ||
          (left < middle && compare(source[left]!, source[right]!) <= 0)
            ? source[left++]!
            : source[right++]!;
      }
    }
    [source, target] = [target, source];
  }
  return source;
};

export const markOverlaps = async (
  header: UnwindInfoHeader,
  starts: Uint32Array,
  ends: Uint32Array,
  issues: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<number> => {
  const reserved = unwindHeaderExtents(header).filter(
    (extent) => extent.start < extent.end,
  );
  const pages = starts.length;
  const startOf = (at: number): number =>
    at < pages ? starts[at]! : reserved[at - pages]!.start;
  const endOf = (at: number): number =>
    at < pages ? ends[at]! : reserved[at - pages]!.end;
  const order = new Uint32Array(pages + reserved.length);
  for (let at = 0; at < order.length; at += 1) order[at] = at;
  const sorted = await sortCooperatively(
    order,
    (left, right) => startOf(left) - startOf(right) || left - right,
    signal,
  );
  let furthest = -1;
  let furthestHeader = -1;
  let overlappingHeaderArrays = 0;
  let swept = 0;
  for (const current of sorted) {
    swept += 1;
    if (yieldDue(swept)) await yieldToCaller(signal);
    if (startOf(current) === endOf(current)) continue;
    if (furthest >= 0 && startOf(current) < endOf(furthest)) {
      for (const at of [current, furthest])
        if (at < pages) issues[at]! |= pageIssueBit("overlaps");
    }
    if (current >= pages) {
      if (furthestHeader >= 0 && startOf(current) < endOf(furthestHeader))
        overlappingHeaderArrays += 1;
      if (furthestHeader < 0 || endOf(current) > endOf(furthestHeader))
        furthestHeader = current;
    }
    if (furthest < 0 || endOf(current) > endOf(furthest)) furthest = current;
  }
  return overlappingHeaderArrays;
};

const countUnwindFunctions = async (
  table: UnwindTable,
  signal: AbortSignal | undefined,
): Promise<number> => {
  const { section, header } = table;
  const sentinel = header.index.count - 1;
  let functions = 0;
  for (let at = 0; at < sentinel; at += 1) {
    if (yieldDue(at)) await yieldToCaller(signal);
    const page = readUnwindPage(section, indexEntryAt(table, at).pageOffset);
    if (page.kind === "missing" || page.kind === "unknown") continue;
    functions += page.entries.count;
  }
  return functions;
};

const scanPages = async (
  table: UnwindTable,
  signal: AbortSignal | undefined,
): Promise<PageScan> => {
  const { section, header } = table;
  const sentinel = header.index.count - 1;
  const issues = new Uint8Array(header.index.count);
  const starts = new Uint32Array(sentinel);
  const ends = new Uint32Array(sentinel);
  let functions = 0;
  let previous = -1;
  for (let at = 0; at <= sentinel; at += 1) {
    if (yieldDue(at)) await yieldToCaller(signal);
    const entry = indexEntryAt(table, at);
    if (entry.functionOffset <= previous)
      issues[at]! |= pageIssueBit("out_of_order");
    previous = entry.functionOffset;
    if (at === sentinel) {
      if (entry.pageOffset !== 0)
        issues[at]! |= pageIssueBit("sentinel_has_page");
      break;
    }
    const page = readUnwindPage(section, entry.pageOffset);
    if (page.kind === "missing") {
      issues[at]! |= pageIssueBit("missing_page");
      continue;
    }
    if (page.kind === "unknown") {
      issues[at]! |= pageIssueBit("unknown_kind");
      continue;
    }
    functions += page.entries.count;
    if (unwindPageArraysOverlap(entry.pageOffset, page))
      issues[at]! |= pageIssueBit("arrays_overlap");
    const extent = unwindPageExtent(entry.pageOffset, page);
    starts[at] = extent.start;
    ends[at] = extent.end;
  }
  return {
    functions,
    issues,
    overlappingHeaderArrays: await markOverlaps(
      header,
      starts,
      ends,
      issues,
      signal,
    ),
  };
};

interface PagePlacement {
  readonly index: number;
  readonly entry: UnwindIndexEntry;
  readonly page: UnwindPage | null;
  readonly firstFunction: number;
  readonly lsdaCount: number;
  readonly issues: number;
}

const describePage = ({
  index,
  entry,
  page,
  firstFunction,
  lsdaCount,
  issues,
}: PagePlacement): MachoUnwindPage => {
  const layout = decodedPage(page);
  return {
    index,
    kind: page === null ? "sentinel" : page.kind,
    raw_kind: page === null || page.kind === "missing" ? null : page.rawKind,
    function_offset: hex(entry.functionOffset),
    second_level_section_offset: entry.pageOffset,
    lsda_section_offset: entry.lsdaOffset,
    first_function_index:
      layout === null || layout.entries.count === 0 ? null : firstFunction,
    function_count: layout?.entries.count ?? 0,
    page_encoding_count: layout?.encodings.count ?? 0,
    lsda_count: lsdaCount,
    issues: PAGE_ISSUES.filter((issue) => (issues & pageIssueBit(issue)) !== 0),
  };
};

export type UnwindTableCoverage = Pick<
  MachoUnwindRanges["coverage"],
  | "total_functions"
  | "function_continuations"
  | "dwarf_functions"
  | "lsda_functions"
  | "functions_with_issues"
  | "total_pages"
  | "undecoded_pages"
  | "pages_with_issues"
  | "total_lsda_entries"
  | "unmatched_lsda_entries"
  | "unsorted_lsda_entries"
  | "overlapping_header_arrays"
>;

const NO_TABLE: UnwindTableCoverage = {
  total_functions: 0,
  function_continuations: 0,
  dwarf_functions: 0,
  lsda_functions: 0,
  functions_with_issues: 0,
  total_pages: 0,
  undecoded_pages: 0,
  pages_with_issues: 0,
  total_lsda_entries: 0,
  unmatched_lsda_entries: 0,
  unsorted_lsda_entries: 0,
  overlapping_header_arrays: 0,
};

export interface DecodedUnwindTable {
  readonly coverage: UnwindTableCoverage;
  readonly functions: readonly MachoUnwindFunction[];
  readonly pages: readonly MachoUnwindPage[];
  readonly total: number;
}

export const NO_UNWIND_TABLE: DecodedUnwindTable = {
  coverage: NO_TABLE,
  functions: [],
  pages: [],
  total: 0,
};

class UnwindTableDecoder {
  readonly #coverage: { -readonly [Key in keyof UnwindTableCoverage]: number };
  readonly #functions: MachoUnwindFunction[] = [];
  readonly #pages: MachoUnwindPage[] = [];
  #selected = 0;
  #functionIndex = 0;
  #previousOffset = 0;
  #previousLsda = -1;

  constructor(
    private readonly table: UnwindTable,
    private readonly scan: PageScan,
    private readonly context: UnwindFunctionContext,
    private readonly input: InspectMachoUnwindRangesInput,
  ) {
    const { header } = table;
    this.#coverage = {
      ...NO_TABLE,
      total_functions: scan.functions,
      total_pages: header.index.count - 1,
      total_lsda_entries: header.lsda.count,
      overlapping_header_arrays: scan.overlappingHeaderArrays,
    };
  }

  async decode(signal: AbortSignal | undefined): Promise<DecodedUnwindTable> {
    const { table, scan } = this;
    const { index } = table.header;
    let entry = indexEntryAt(table, 0);
    for (let at = 0; at < index.count; at += 1) {
      if (yieldDue(at)) await yieldToCaller(signal);
      if (scan.issues[at] !== 0) this.#coverage.pages_with_issues += 1;
      if (at === index.count - 1) {
        this.#visitPage(at, entry, null, 0);
        break;
      }
      const next = indexEntryAt(table, at + 1);
      await this.#decodePage({ at, entry, next }, signal);
      entry = next;
    }
    return {
      coverage: this.#coverage,
      functions: this.#functions,
      pages: this.#pages,
      total: this.input.kind === "pages" ? index.count : this.#selected,
    };
  }

  #inRequestedPage(at: number): boolean {
    const { offset, limit } = this.input;
    return at >= offset && at < offset + limit;
  }

  #visitPage(
    index: number,
    entry: UnwindIndexEntry,
    page: UnwindPage | null,
    lsdaCount: number,
  ): void {
    if (this.input.kind !== "pages" || !this.#inRequestedPage(index)) return;
    this.#pages.push(
      describePage({
        index,
        entry,
        page,
        firstFunction: this.#functionIndex,
        lsdaCount,
        issues: this.scan.issues[index]!,
      }),
    );
  }

  async #decodePage(
    {
      at: index,
      entry,
      next,
    }: {
      readonly at: number;
      readonly entry: UnwindIndexEntry;
      readonly next: UnwindIndexEntry;
    },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { section, header } = this.table;
    const page = readUnwindPage(section, entry.pageOffset);
    const { from, to } = unwindLsdaSlice(header.lsda, entry, next);
    this.#visitPage(index, entry, page, to - from);
    const layout = decodedPage(page);
    const count = layout === null ? 0 : layout.entries.count;
    const read = (at: number) =>
      readUnwindEntry(section, {
        common: header.commonEncodings,
        base: entry.functionOffset,
        page: layout!,
        at,
      });
    const wanted = new Set<number>();
    for (let at = 0; at < count; at += 1) wanted.add(read(at).functionOffset);
    const lsda = await this.#readLsda(from, to, wanted, signal);
    if (layout === null) {
      this.#coverage.undecoded_pages += 1;
      this.#coverage.unmatched_lsda_entries += to - from;
      return;
    }
    const matched = new Set<number>();
    let current = count === 0 ? null : read(0);
    for (let at = 1; current !== null; at += 1) {
      if (yieldDue(this.#functionIndex)) await yieldToCaller(signal);
      const following = at < count ? read(at) : null;
      const lsdaOffset = lsda.get(current.functionOffset);
      if (lsdaOffset !== undefined) matched.add(current.functionOffset);
      this.#visitFunction({
        index: this.#functionIndex,
        pageIndex: index,
        functionOffset: current.functionOffset,
        encoding: current.encoding,
        previousOffset: this.#previousOffset,
        endOffset: following?.functionOffset ?? next.functionOffset,
        pageStart: entry.functionOffset,
        pageEnd: next.functionOffset,
        lsdaOffset,
      });
      current = following;
    }
    this.#coverage.unmatched_lsda_entries += to - from - matched.size;
  }

  async #readLsda(
    from: number,
    to: number,
    wanted: ReadonlySet<number>,
    signal: AbortSignal | undefined,
  ): Promise<Map<number, number>> {
    const { section, header } = this.table;
    const offsets = new Map<number, number>();
    for (let at = from; at < to; at += 1) {
      if (yieldDue(at)) await yieldToCaller(signal);
      const { functionOffset, lsdaOffset } = readUnwindLsdaEntry(
        section,
        header.lsda,
        at,
      );
      if (functionOffset <= this.#previousLsda)
        this.#coverage.unsorted_lsda_entries += 1;
      this.#previousLsda = functionOffset;
      if (wanted.has(functionOffset) && !offsets.has(functionOffset))
        offsets.set(functionOffset, lsdaOffset);
    }
    return offsets;
  }

  #visitFunction(placement: UnwindFunctionPlacement): void {
    const classified = classifyUnwindFunction(this.context, placement);
    const selects = (kind: InspectMachoUnwindRangesInput["kind"]): boolean =>
      selectsUnwindFunction(kind, classified, placement.lsdaOffset);
    this.#previousOffset = placement.functionOffset;
    this.#functionIndex += 1;
    if (classified.decoded?.functionStart === false)
      this.#coverage.function_continuations += 1;
    if (selects("dwarf")) this.#coverage.dwarf_functions += 1;
    if (selects("lsda")) this.#coverage.lsda_functions += 1;
    if (selects("issues")) this.#coverage.functions_with_issues += 1;
    if (!selects(this.input.kind)) return;
    if (this.#inRequestedPage(this.#selected))
      this.#functions.push(
        describeUnwindFunction(this.context, placement, classified),
      );
    this.#selected += 1;
  }
}

export const decodeUnwindTable = async (
  table: UnwindTable,
  context: UnwindFunctionContext,
  input: InspectMachoUnwindRangesInput,
  signal: AbortSignal | undefined,
): Promise<DecodedUnwindTable> => {
  const { index, lsda } = table.header;
  const required =
    (await countUnwindFunctions(table, signal)) + index.count + lsda.count;
  if (required > input.max_entries)
    throw new BinaryResourceFailure(
      "structure",
      input.max_entries,
      `Mach-O unwind tables hold ${String(required)} function, index and LSDA entries, above max_entries (${String(input.max_entries)})`,
      MACHO_UNWIND_ENTRY_LIMIT,
      "entries",
      required,
    );
  const scan = await scanPages(table, signal);
  return new UnwindTableDecoder(table, scan, context, input).decode(signal);
};
