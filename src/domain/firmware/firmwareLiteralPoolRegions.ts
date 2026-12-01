import type { Element } from "@xmldom/xmldom";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  parseXmlDocumentWithinNodeLimit,
  xmlChildrenNamed,
  xmlFirstChildNamed,
} from "../xmlDocument.js";
import {
  DEFAULT_LITERAL_POOL_MAX_SVD_XML_NODES,
  type FirmwareLiteralPoolIsa,
  type LiteralPoolAttributionBasis,
  type LiteralPoolRegionKind,
} from "./firmwareLiteralPools.js";

export interface SvdAddressInterval {
  readonly name: string;
  readonly peripheralBase: number;
  readonly startAddress: number;
  readonly endAddress: number;
}

export interface SvdDisjointSegment {
  readonly startAddress: number;
  readonly endAddress: number;
  /** Null when two distinct peripherals declare equal-width overlapping blocks. */
  readonly match: {
    readonly name: string;
    readonly baseAddress: number;
  } | null;
}

export interface SvdPeripheralProfile {
  readonly peripheralCount: number;
  readonly intervals: readonly SvdAddressInterval[];
  readonly segments: readonly SvdDisjointSegment[];
}

export const EMPTY_SVD_PERIPHERAL_PROFILE: SvdPeripheralProfile = Object.freeze(
  {
    peripheralCount: 0,
    intervals: [],
    segments: [],
  },
);

export type SvdPeripheralParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

export interface ConstantClassification {
  readonly regionKind: LiteralPoolRegionKind;
  readonly basis: LiteralPoolAttributionBasis;
  readonly architecturalBlock: string | null;
  readonly svdPeripheral: string | null;
  readonly svdRegisterOffset: string | null;
  readonly mmioBaseAddress: number | null;
}

interface RelativeSpanDescriptor {
  readonly offset: number;
  readonly size: number;
  readonly count: number;
  readonly stride: number;
}

interface RawSvdPeripheral {
  readonly name: string;
  readonly baseAddress: number;
  readonly derivedFrom: string | null;
  readonly ownDescriptors: readonly RelativeSpanDescriptor[];
  readonly ownExpandedCount: number;
}

const CLASSIFICATION_CACHE_CAPACITY = 65_536;
const SVD_COOPERATIVE_STEP = 16_384;

export const formatHex32 = (value: number): string =>
  `0x${(value >>> 0).toString(16).padStart(8, "0")}`;

export const formatHexCompact = (value: number): string =>
  `0x${(value >>> 0).toString(16)}`;

const trimmedText = (element: Element | undefined): string | null => {
  if (element === undefined) return null;
  const text = (element.textContent ?? "").trim();
  return text.length > 0 ? `${text}` : null;
};

const parseUnsigned32 = (raw: string): number | null => {
  const normalized = raw.trim();
  const parsed = /^0x[0-9a-fA-F]+$/u.test(normalized)
    ? Number.parseInt(normalized.slice(2), 16)
    : /^[0-9]+$/u.test(normalized)
      ? Number.parseInt(normalized, 10)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
    return null;
  }
  return parsed;
};

const extractAddressBlockDescriptors = (
  peripheralEl: Element,
): RelativeSpanDescriptor[] => {
  const blocks: RelativeSpanDescriptor[] = [];
  for (const block of xmlChildrenNamed(peripheralEl, "addressBlock")) {
    const usage = (
      trimmedText(xmlFirstChildNamed(block, "usage")) ?? ""
    ).toLowerCase();
    if (usage === "reserved") continue;
    const offsetText = trimmedText(xmlFirstChildNamed(block, "offset"));
    const sizeText = trimmedText(xmlFirstChildNamed(block, "size"));
    if (offsetText === null || sizeText === null) continue;
    const blockOffset = parseUnsigned32(offsetText);
    const blockSize = parseUnsigned32(sizeText);
    if (blockOffset === null || blockSize === null || blockSize === 0) continue;
    blocks.push({ offset: blockOffset, size: blockSize, count: 1, stride: 0 });
  }
  return blocks;
};

const parseRegisterDescriptor = (
  regEl: Element,
  defaultBitWidth: number | null,
  baseOffset = 0,
): RelativeSpanDescriptor | null => {
  const offsetText = trimmedText(xmlFirstChildNamed(regEl, "addressOffset"));
  if (offsetText === null) return null;
  const relOffset = parseUnsigned32(offsetText);
  if (relOffset === null) return null;
  const offset = baseOffset + relOffset;
  if (offset > 0xffff_ffff) return null;

  const ownSizeText = trimmedText(xmlFirstChildNamed(regEl, "size"));
  const bitWidth =
    ownSizeText !== null ? parseUnsigned32(ownSizeText) : defaultBitWidth;
  if (bitWidth === null || bitWidth === 0) return null;
  const singleBytes = Math.ceil(bitWidth / 8);
  if (singleBytes <= 0) return null;

  const dimText = trimmedText(xmlFirstChildNamed(regEl, "dim"));
  if (dimText === null) {
    return { offset, size: singleBytes, count: 1, stride: 0 };
  }
  const dim = parseUnsigned32(dimText);
  const incText = trimmedText(xmlFirstChildNamed(regEl, "dimIncrement"));
  const inc = incText !== null ? parseUnsigned32(incText) : singleBytes;
  if (dim === null || dim === 0 || inc === null || inc < singleBytes) {
    return null;
  }
  if (inc === singleBytes) {
    const contiguousBytes = Math.min(0x1_0000_0000, dim * singleBytes);
    return { offset, size: contiguousBytes, count: 1, stride: 0 };
  }
  return { offset, size: singleBytes, count: dim, stride: inc };
};

interface RegisterWalkFrame {
  readonly el: Element;
  readonly baseOffset: number;
  readonly defaultBits: number | null;
}

const directRegisterOrClusterChildren = (container: Element): Element[] => {
  const children: Element[] = [];
  for (
    let node = container.firstChild;
    node !== null;
    node = node.nextSibling
  ) {
    if (node.nodeType !== 1) continue;
    const child = node as Element;
    if (child.localName === "register" || child.localName === "cluster") {
      children.push(child);
    }
  }
  return children;
};

interface SvdExpansionBudget {
  // not-an-allowance: profile-wide expanded cluster/register frame counter bounded by max_svd_nodes
  expandedFrames: number;
  // not-an-allowance: cooperative step counter for SVD register/cluster walking
  stepsSinceYield: number;
}

function* extractRegisterDescriptorsSteps(
  peripheralEl: Element,
  deviceDefaultBits: number | null,
  maxSvdNodes: number,
  budget: SvdExpansionBudget,
): Generator<
  "step",
  Result<RelativeSpanDescriptor[], SvdPeripheralParseError>,
  void
> {
  const registersEl = xmlFirstChildNamed(peripheralEl, "registers");
  if (registersEl === undefined) return ok([]);
  const periphSizeText = trimmedText(xmlFirstChildNamed(peripheralEl, "size"));
  const defaultBits =
    periphSizeText !== null
      ? parseUnsigned32(periphSizeText)
      : deviceDefaultBits;
  const descriptors: RelativeSpanDescriptor[] = [];
  const stack: RegisterWalkFrame[] = [
    { el: registersEl, baseOffset: 0, defaultBits },
  ];

  while (stack.length > 0) {
    budget.stepsSinceYield += 1;
    if (budget.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      budget.stepsSinceYield = 0;
      yield "step";
    }
    const frame = stack.pop()!;
    if (frame.el.localName === "register") {
      const desc = parseRegisterDescriptor(
        frame.el,
        frame.defaultBits,
        frame.baseOffset,
      );
      if (desc !== null) descriptors.push(desc);
      continue;
    }

    const children = directRegisterOrClusterChildren(frame.el);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]!;
      if (child.localName === "register") {
        if (budget.expandedFrames + 1 > maxSvdNodes) {
          return err(
            decodeLimit(
              "cmsis-svd",
              `svd_xml register cluster expansion requires at least ${String(budget.expandedFrames + 1)} frames across the profile, exceeding max_svd_nodes (${String(maxSvdNodes)}).`,
              {
                name: "max_svd_nodes",
                maximum: maxSvdNodes,
                required: budget.expandedFrames + 1,
              },
            ),
          );
        }
        budget.expandedFrames += 1;
        stack.push({
          el: child,
          baseOffset: frame.baseOffset,
          defaultBits: frame.defaultBits,
        });
        continue;
      }

      const offsetText = trimmedText(
        xmlFirstChildNamed(child, "addressOffset"),
      );
      if (offsetText === null) continue;
      const clusterOffset = parseUnsigned32(offsetText);
      if (clusterOffset === null) continue;
      const ownSizeText = trimmedText(xmlFirstChildNamed(child, "size"));
      const clusterBits =
        ownSizeText !== null ? parseUnsigned32(ownSizeText) : frame.defaultBits;
      const dimText = trimmedText(xmlFirstChildNamed(child, "dim"));
      if (dimText === null) {
        const nextBase = frame.baseOffset + clusterOffset;
        if (nextBase <= 0xffff_ffff) {
          if (budget.expandedFrames + 1 > maxSvdNodes) {
            return err(
              decodeLimit(
                "cmsis-svd",
                `svd_xml register cluster expansion requires at least ${String(budget.expandedFrames + 1)} frames across the profile, exceeding max_svd_nodes (${String(maxSvdNodes)}).`,
                {
                  name: "max_svd_nodes",
                  maximum: maxSvdNodes,
                  required: budget.expandedFrames + 1,
                },
              ),
            );
          }
          budget.expandedFrames += 1;
          stack.push({
            el: child,
            baseOffset: nextBase,
            defaultBits: clusterBits,
          });
        }
        continue;
      }

      const dim = parseUnsigned32(dimText);
      const incText = trimmedText(xmlFirstChildNamed(child, "dimIncrement"));
      const inc = incText !== null ? parseUnsigned32(incText) : null;
      if (dim === null || dim === 0 || inc === null || inc === 0) continue;
      if (budget.expandedFrames + dim > maxSvdNodes) {
        return err(
          decodeLimit(
            "cmsis-svd",
            `svd_xml register cluster expansion requires at least ${String(budget.expandedFrames + dim)} frames across the profile, exceeding max_svd_nodes (${String(maxSvdNodes)}).`,
            {
              name: "max_svd_nodes",
              maximum: maxSvdNodes,
              required: budget.expandedFrames + dim,
            },
          ),
        );
      }
      budget.expandedFrames += dim;
      for (let idx = dim - 1; idx >= 0; idx -= 1) {
        budget.stepsSinceYield += 1;
        if (budget.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
          budget.stepsSinceYield = 0;
          yield "step";
        }
        const instBase = frame.baseOffset + clusterOffset + idx * inc;
        if (instBase <= 0xffff_ffff) {
          stack.push({
            el: child,
            baseOffset: instBase,
            defaultBits: clusterBits,
          });
        }
      }
    }
  }
  return ok(descriptors);
}

interface ResolvedPeripheralSpans {
  readonly descriptors: readonly RelativeSpanDescriptor[];
  readonly expandedCount: number;
}

const EMPTY_RESOLVED_SPANS: ResolvedPeripheralSpans = Object.freeze({
  descriptors: [],
  expandedCount: 0,
});

const resolvePeripheralDescriptors = (
  startName: string,
  byName: ReadonlyMap<string, RawSvdPeripheral>,
  memo: Map<string, ResolvedPeripheralSpans>,
): ResolvedPeripheralSpans => {
  const existing = memo.get(startName);
  if (existing !== undefined) return existing;

  const chain: string[] = [];
  const inChain = new Set<string>();
  let current: string | null = startName;
  let terminal: ResolvedPeripheralSpans = EMPTY_RESOLVED_SPANS;

  while (current !== null) {
    const cached = memo.get(current);
    if (cached !== undefined) {
      terminal = cached;
      break;
    }
    if (inChain.has(current)) {
      terminal = EMPTY_RESOLVED_SPANS;
      break;
    }
    const entry = byName.get(current);
    if (entry === undefined) {
      terminal = EMPTY_RESOLVED_SPANS;
      break;
    }
    if (entry.ownDescriptors.length > 0) {
      terminal = {
        descriptors: entry.ownDescriptors,
        expandedCount: entry.ownExpandedCount,
      };
      memo.set(current, terminal);
      break;
    }
    chain.push(current);
    inChain.add(current);
    current = entry.derivedFrom;
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    memo.set(chain[i]!, terminal);
  }
  return terminal;
};

class MinNumberHeap {
  readonly #items: number[] = [];
  // not-an-allowance: counts heap sifts so overlapping SVD sweeps yield cooperatively
  ops = 0;

  peek(): number | undefined {
    return this.#items[0];
  }

  push(value: number): void {
    this.#items.push(value);
    let idx = this.#items.length - 1;
    while (idx > 0) {
      this.ops += 1;
      const parent = (idx - 1) >>> 1;
      if (this.#items[idx]! >= this.#items[parent]!) break;
      const tmp = this.#items[parent]!;
      this.#items[parent] = this.#items[idx]!;
      this.#items[idx] = tmp;
      idx = parent;
    }
  }

  pop(): number | undefined {
    if (this.#items.length === 0) return undefined;
    const top = this.#items[0]!;
    const last = this.#items.pop()!;
    if (this.#items.length > 0) {
      this.#items[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  #siftDown(start: number): void {
    let idx = start;
    const len = this.#items.length;
    while (true) {
      this.ops += 1;
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && this.#items[left]! < this.#items[smallest]!) {
        smallest = left;
      }
      if (right < len && this.#items[right]! < this.#items[smallest]!) {
        smallest = right;
      }
      if (smallest === idx) break;
      const tmp = this.#items[idx]!;
      this.#items[idx] = this.#items[smallest]!;
      this.#items[smallest] = tmp;
      idx = smallest;
    }
  }
}

interface IndexedInterval {
  readonly ownerId: number;
  readonly startAddress: number;
  readonly endAddress: number;
  readonly span: number;
}

function* buildDisjointSegmentsSteps(
  intervals: readonly SvdAddressInterval[],
): Generator<"step", SvdDisjointSegment[], void> {
  if (intervals.length === 0) return [];
  const owners: { readonly name: string; readonly baseAddress: number }[] = [];
  const ownersByName = new Map<string, Map<number, number>>();
  const indexed: IndexedInterval[] = [];
  const coords = new Set<number>();

  for (let i = 0; i < intervals.length; i += 1) {
    if (i > 0 && i % SVD_COOPERATIVE_STEP === 0) yield "step";
    const iv = intervals[i]!;
    let byBase = ownersByName.get(iv.name);
    if (byBase === undefined) {
      byBase = new Map<number, number>();
      ownersByName.set(iv.name, byBase);
    }
    let ownerId = byBase.get(iv.peripheralBase);
    if (ownerId === undefined) {
      ownerId = owners.length;
      owners.push({ name: iv.name, baseAddress: iv.peripheralBase });
      byBase.set(iv.peripheralBase, ownerId);
    }
    indexed.push({
      ownerId,
      startAddress: iv.startAddress,
      endAddress: iv.endAddress,
      span: iv.endAddress - iv.startAddress,
    });
    coords.add(iv.startAddress);
    coords.add(iv.endAddress);
  }

  const starts = [...indexed].sort(
    (a, b) => a.startAddress - b.startAddress || a.endAddress - b.endAddress,
  );
  const ends = [...indexed].sort(
    (a, b) => a.endAddress - b.endAddress || a.startAddress - b.startAddress,
  );
  const points = [...coords].sort((a, b) => a - b);

  const bucketsBySpan = new Map<number, Map<number, number>>();
  const inHeap = new Set<number>();
  const spanHeap = new MinNumberHeap();
  const segments: SvdDisjointSegment[] = [];
  let startIdx = 0;
  let endIdx = 0;

  for (let i = 0; i + 1 < points.length; i += 1) {
    if (
      (i > 0 && i % SVD_COOPERATIVE_STEP === 0) ||
      spanHeap.ops >= SVD_COOPERATIVE_STEP
    ) {
      spanHeap.ops = 0;
      yield "step";
    }
    const segStart = points[i]!;
    const segEnd = points[i + 1]!;

    while (endIdx < ends.length && ends[endIdx]!.endAddress <= segStart) {
      const iv = ends[endIdx]!;
      const bucket = bucketsBySpan.get(iv.span);
      if (bucket !== undefined) {
        const nextCount = (bucket.get(iv.ownerId) ?? 0) - 1;
        if (nextCount <= 0) {
          bucket.delete(iv.ownerId);
        } else {
          bucket.set(iv.ownerId, nextCount);
        }
      }
      endIdx += 1;
    }

    while (
      startIdx < starts.length &&
      starts[startIdx]!.startAddress <= segStart
    ) {
      const iv = starts[startIdx]!;
      if (iv.endAddress > segStart) {
        let bucket = bucketsBySpan.get(iv.span);
        if (bucket === undefined) {
          bucket = new Map<number, number>();
          bucketsBySpan.set(iv.span, bucket);
        }
        bucket.set(iv.ownerId, (bucket.get(iv.ownerId) ?? 0) + 1);
        if (!inHeap.has(iv.span)) {
          inHeap.add(iv.span);
          spanHeap.push(iv.span);
        }
      }
      startIdx += 1;
    }

    while (spanHeap.peek() !== undefined) {
      const minSpan = spanHeap.peek()!;
      const bucket = bucketsBySpan.get(minSpan);
      if (bucket === undefined || bucket.size === 0) {
        spanHeap.pop();
        inHeap.delete(minSpan);
        bucketsBySpan.delete(minSpan);
      } else {
        break;
      }
    }

    const activeSpan = spanHeap.peek();
    if (activeSpan === undefined) continue;
    const activeBucket = bucketsBySpan.get(activeSpan)!;
    const match: SvdDisjointSegment["match"] =
      activeBucket.size > 1 ? null : owners[activeBucket.keys().next().value!]!;

    const prev = segments[segments.length - 1];
    const sameMatch =
      prev !== undefined &&
      prev.endAddress === segStart &&
      ((prev.match === null && match === null) ||
        (prev.match !== null &&
          match !== null &&
          prev.match.name === match.name &&
          prev.match.baseAddress === match.baseAddress));
    if (sameMatch && prev !== undefined) {
      segments[segments.length - 1] = {
        startAddress: prev.startAddress,
        endAddress: segEnd,
        match: prev.match,
      };
    } else {
      segments.push({ startAddress: segStart, endAddress: segEnd, match });
    }
  }
  return segments;
}

function* collectRawSvdPeripheralsSteps(
  peripheralsEl: Element,
  deviceDefaultBits: number | null,
  maxSvdNodes: number,
): Generator<
  "step",
  Result<
    {
      readonly rawEntries: readonly RawSvdPeripheral[];
      readonly byName: ReadonlyMap<string, RawSvdPeripheral>;
    },
    SvdPeripheralParseError
  >,
  void
> {
  const rawEntries: RawSvdPeripheral[] = [];
  const byName = new Map<string, RawSvdPeripheral>();
  const budget: SvdExpansionBudget = {
    expandedFrames: 0,
    stepsSinceYield: 0,
  };

  for (const periphEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    budget.stepsSinceYield += 1;
    if (budget.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      budget.stepsSinceYield = 0;
      yield "step";
    }
    const name = trimmedText(xmlFirstChildNamed(periphEl, "name"));
    const baseText = trimmedText(xmlFirstChildNamed(periphEl, "baseAddress"));
    if (name === null || baseText === null) continue;
    const baseAddress = parseUnsigned32(baseText);
    if (baseAddress === null) continue;
    if (byName.has(name)) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD declares duplicate <peripheral> name ${JSON.stringify(name)}.`,
        ),
      );
    }
    const rawDerived = periphEl.getAttribute("derivedFrom") as string | null;
    const derivedAttr = (rawDerived ?? "").trim();
    const derivedFrom = derivedAttr.length > 0 ? derivedAttr : null;
    const blockDescriptors = extractAddressBlockDescriptors(periphEl);
    let ownDescriptors: readonly RelativeSpanDescriptor[];
    if (blockDescriptors.length > 0) {
      ownDescriptors = blockDescriptors;
    } else {
      const regRes = yield* extractRegisterDescriptorsSteps(
        periphEl,
        deviceDefaultBits,
        maxSvdNodes,
        budget,
      );
      if (!regRes.ok) return regRes;
      ownDescriptors = regRes.value;
    }
    let ownExpandedCount = 0;
    for (const desc of ownDescriptors) ownExpandedCount += desc.count;
    const entry: RawSvdPeripheral = {
      name,
      baseAddress,
      derivedFrom,
      ownDescriptors,
      ownExpandedCount,
    };
    rawEntries.push(entry);
    byName.set(name, entry);
  }
  return ok({ rawEntries, byName });
}

function* expandSvdIntervalsSteps(
  rawEntries: readonly RawSvdPeripheral[],
  byName: ReadonlyMap<string, RawSvdPeripheral>,
  memo: Map<string, ResolvedPeripheralSpans>,
): Generator<"step", SvdAddressInterval[], void> {
  const intervals: SvdAddressInterval[] = [];
  // not-an-allowance: cooperative yield step counter during bounded SVD interval materialization
  let emittedSinceYield = 0;

  for (const entry of rawEntries) {
    const resolved = resolvePeripheralDescriptors(entry.name, byName, memo);
    for (const desc of resolved.descriptors) {
      for (let idx = 0; idx < desc.count; idx += 1) {
        emittedSinceYield += 1;
        if (emittedSinceYield >= SVD_COOPERATIVE_STEP) {
          emittedSinceYield = 0;
          yield "step";
        }
        const relOffset = desc.offset + idx * desc.stride;
        const startAddress = entry.baseAddress + relOffset;
        if (startAddress >= 0x1_0000_0000) break;
        const endAddress = Math.min(0x1_0000_0000, startAddress + desc.size);
        if (endAddress <= startAddress) continue;
        intervals.push({
          name: entry.name,
          peripheralBase: entry.baseAddress,
          startAddress,
          endAddress,
        });
      }
    }
  }
  return intervals;
}

/** Cooperative generator parsing CMSIS-SVD `<peripheral>` spans and multi-hop `derivedFrom` chains. */
export function* parseSvdPeripheralSpansSteps(
  svdXml: string,
  maxSvdNodes: number = DEFAULT_LITERAL_POOL_MAX_SVD_XML_NODES,
): Generator<
  "step",
  Result<SvdPeripheralProfile, SvdPeripheralParseError>,
  void
> {
  const docResult = parseXmlDocumentWithinNodeLimit(svdXml, {
    maximumNodes: maxSvdNodes,
    lineEndings: "normalize",
  });
  if (!docResult.ok) {
    const failure = docResult.error;
    if ("kind" in failure && failure.kind === "node-limit") {
      return err(
        decodeLimit(
          "cmsis-svd",
          `svd_xml exceeded the ${String(failure.maximum)}-node XML budget`,
          { name: "max_svd_nodes", maximum: failure.maximum },
        ),
      );
    }
    return err(failure);
  }

  const root = docResult.value.documentElement;
  if (root === null || root.localName !== "device") {
    return err(
      malformedInput("cmsis-svd", "CMSIS-SVD root element must be <device>."),
    );
  }

  const peripheralsEl = xmlFirstChildNamed(root, "peripherals");
  if (peripheralsEl === undefined) return ok(EMPTY_SVD_PERIPHERAL_PROFILE);

  const devSizeText = trimmedText(xmlFirstChildNamed(root, "size"));
  const deviceDefaultBits =
    devSizeText !== null ? parseUnsigned32(devSizeText) : null;

  const rawResult = yield* collectRawSvdPeripheralsSteps(
    peripheralsEl,
    deviceDefaultBits,
    maxSvdNodes,
  );
  if (!rawResult.ok) return rawResult;
  const { rawEntries, byName } = rawResult.value;
  const memo = new Map<string, ResolvedPeripheralSpans>();

  // Account for inherited and array-expanded intervals before allocating them.
  let requiredIntervals = 0;
  for (let i = 0; i < rawEntries.length; i += 1) {
    if (i > 0 && i % SVD_COOPERATIVE_STEP === 0) yield "step";
    const resolved = resolvePeripheralDescriptors(
      rawEntries[i]!.name,
      byName,
      memo,
    );
    requiredIntervals += resolved.expandedCount;
  }
  if (requiredIntervals > maxSvdNodes) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml peripheral inheritance and register arrays expand to ${String(requiredIntervals)} intervals, exceeding max_svd_nodes (${String(maxSvdNodes)}).`,
        {
          name: "max_svd_nodes",
          maximum: maxSvdNodes,
          required: requiredIntervals,
        },
      ),
    );
  }

  const intervals = yield* expandSvdIntervalsSteps(rawEntries, byName, memo);
  const segments = yield* buildDisjointSegmentsSteps(intervals);
  return ok({
    peripheralCount: rawEntries.length,
    intervals,
    segments,
  });
}

/** Synchronous drain of `parseSvdPeripheralSpansSteps` for callers without an event loop. */
export const parseSvdPeripheralSpans = (
  svdXml: string,
  maxSvdNodes: number = DEFAULT_LITERAL_POOL_MAX_SVD_XML_NODES,
): Result<SvdPeripheralProfile, SvdPeripheralParseError> => {
  const steps = parseSvdPeripheralSpansSteps(svdXml, maxSvdNodes);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
};

const CORTEX_M_EXACT_REGISTERS: ReadonlyMap<number, string> = new Map([
  [0xe000_ed08, "SCB.VTOR"],
  [0xe000_ed0c, "SCB.AIRCR"],
  [0xe000_ed88, "SCB.CPACR"],
]);

/** Architecturally defined ARMv7-M / ARMv8-M PPB & SCS register blocks; reserved gaps stay unnamed. */
const CORTEX_M_PPB_RANGES: readonly {
  readonly start: number;
  readonly end: number;
  readonly name: string;
}[] = [
  { start: 0xe000_0000, end: 0xe000_0fff, name: "ITM" },
  { start: 0xe000_1000, end: 0xe000_1fff, name: "DWT" },
  { start: 0xe000_2000, end: 0xe000_2fff, name: "FPB" },
  { start: 0xe000_e004, end: 0xe000_e00f, name: "SCB" },
  { start: 0xe000_e010, end: 0xe000_e01f, name: "SysTick" },
  { start: 0xe000_e100, end: 0xe000_e13f, name: "NVIC" },
  { start: 0xe000_e180, end: 0xe000_e1bf, name: "NVIC" },
  { start: 0xe000_e200, end: 0xe000_e23f, name: "NVIC" },
  { start: 0xe000_e280, end: 0xe000_e2bf, name: "NVIC" },
  { start: 0xe000_e300, end: 0xe000_e33f, name: "NVIC" },
  { start: 0xe000_e380, end: 0xe000_e3bf, name: "NVIC" },
  { start: 0xe000_e400, end: 0xe000_e5ef, name: "NVIC" },
  { start: 0xe000_ed00, end: 0xe000_ed8f, name: "SCB" },
  { start: 0xe000_ed90, end: 0xe000_edbb, name: "MPU" },
  { start: 0xe000_edc0, end: 0xe000_edc7, name: "MPU" },
  { start: 0xe000_edd0, end: 0xe000_ede3, name: "SAU" },
  { start: 0xe000_edf0, end: 0xe000_edff, name: "CoreDebug" },
  { start: 0xe000_ef00, end: 0xe000_ef03, name: "NVIC" },
  { start: 0xe000_ef34, end: 0xe000_ef4b, name: "FPU" },
  { start: 0xe000_ef50, end: 0xe000_ef7b, name: "SCB" },
  { start: 0xe004_0000, end: 0xe004_0fff, name: "TPIU" },
  { start: 0xe004_1000, end: 0xe004_1fff, name: "ETM" },
];

const classifyCortexMPpbBlock = (value: number): string | null => {
  const exact = CORTEX_M_EXACT_REGISTERS.get(value);
  if (exact !== undefined) return exact;
  let low = 0;
  let high = CORTEX_M_PPB_RANGES.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const range = CORTEX_M_PPB_RANGES[mid]!;
    if (value < range.start) {
      high = mid - 1;
    } else if (value > range.end) {
      low = mid + 1;
    } else {
      return range.name;
    }
  }
  return null;
};

export const findSvdMatch = (
  value: number,
  svdProfile: SvdPeripheralProfile,
): { readonly name: string; readonly baseAddress: number } | undefined => {
  const segments = svdProfile.segments;
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const seg = segments[mid]!;
    if (value < seg.startAddress) {
      high = mid - 1;
    } else if (value >= seg.endAddress) {
      low = mid + 1;
    } else {
      return seg.match ?? undefined;
    }
  }
  return undefined;
};

const nonMmioClassification = (
  regionKind: LiteralPoolRegionKind,
  basis: LiteralPoolAttributionBasis,
): ConstantClassification => ({
  regionKind,
  basis,
  architecturalBlock: null,
  svdPeripheral: null,
  svdRegisterOffset: null,
  mmioBaseAddress: null,
});

const classifyExplicitSvdMatch = (
  u32: number,
  isa: FirmwareLiteralPoolIsa,
  svdMatch: { readonly name: string; readonly baseAddress: number },
): ConstantClassification => {
  const svdRegisterOffset = formatHexCompact(u32 - svdMatch.baseAddress);
  if (isa === "arm-thumb" && u32 >= 0xe000_0000 && u32 <= 0xe00f_ffff) {
    return {
      regionKind: "cortex_m_ppb_scs",
      basis: "explicit_profile",
      architecturalBlock: classifyCortexMPpbBlock(u32),
      svdPeripheral: svdMatch.name,
      svdRegisterOffset,
      mmioBaseAddress: svdMatch.baseAddress,
    };
  }
  const regionKind: LiteralPoolRegionKind =
    isa === "arm-thumb"
      ? "cortex_m_peripheral"
      : isa === "xtensa"
        ? "esp_peripheral"
        : "svd_peripheral";
  return {
    regionKind,
    basis: "explicit_profile",
    architecturalBlock: null,
    svdPeripheral: svdMatch.name,
    svdRegisterOffset,
    mmioBaseAddress: svdMatch.baseAddress,
  };
};

const classifyThumbArchitecturalFallback = (
  u32: number,
): ConstantClassification | null => {
  const fallbackPage = (u32 & 0xffff_f000) >>> 0;
  if (u32 >= 0xe000_0000 && u32 <= 0xe00f_ffff) {
    return {
      regionKind: "cortex_m_ppb_scs",
      basis: "architecture_manual",
      architecturalBlock: classifyCortexMPpbBlock(u32),
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: fallbackPage,
    };
  }
  if (u32 >= 0x4000_0000 && u32 <= 0x5fff_ffff) {
    return {
      regionKind: "cortex_m_peripheral",
      basis: "address_map_convention",
      architecturalBlock: null,
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: fallbackPage,
    };
  }
  if (u32 >= 0x2000_0000 && u32 <= 0x3fff_ffff) {
    return nonMmioClassification("cortex_m_sram", "address_map_convention");
  }
  return null;
};

const classifyXtensaArchitecturalFallback = (
  u32: number,
): ConstantClassification | null => {
  const isEspPeriphBus =
    (u32 >= 0x3ff0_0000 && u32 <= 0x3ff7_ffff) ||
    (u32 >= 0x6000_0000 && u32 <= 0x600f_ffff);
  if (isEspPeriphBus) {
    return {
      regionKind: "esp_peripheral",
      basis: "address_map_convention",
      architecturalBlock: null,
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: (u32 & 0xffff_f000) >>> 0,
    };
  }
  if (u32 >= 0x3ff8_0000 && u32 <= 0x3fff_ffff) {
    return nonMmioClassification("esp_sram_rtc", "address_map_convention");
  }
  return null;
};

const isWithinMappedImage = (
  value: number,
  isa: FirmwareLiteralPoolIsa,
  baseAddress: number,
  fileBytes: number,
): boolean => {
  const candidate = isa === "arm-thumb" ? (value & ~1) >>> 0 : value >>> 0;
  const start = BigInt(baseAddress >>> 0);
  const end = start + BigInt(fileBytes);
  const target = BigInt(candidate);
  return target >= start && target < end;
};

/** Classify a 32-bit literal-pool constant by SVD profile, mapped bounds, and ISA memory map. */
export const classifyLoadedConstant = (options: {
  readonly value: number;
  readonly isa: FirmwareLiteralPoolIsa;
  readonly baseAddress: number;
  readonly fileBytes: number;
  readonly svdProfile: SvdPeripheralProfile;
}): ConstantClassification => {
  const u32 = options.value >>> 0;
  const svdMatch = findSvdMatch(u32, options.svdProfile);
  if (svdMatch !== undefined) {
    return classifyExplicitSvdMatch(u32, options.isa, svdMatch);
  }
  if (
    isWithinMappedImage(
      u32,
      options.isa,
      options.baseAddress,
      options.fileBytes,
    )
  ) {
    return nonMmioClassification("mapped_image", "observed_bounds");
  }
  if (options.isa === "arm-thumb") {
    const thumbMatch = classifyThumbArchitecturalFallback(u32);
    if (thumbMatch !== null) return thumbMatch;
  } else if (options.isa === "xtensa") {
    const xtensaMatch = classifyXtensaArchitecturalFallback(u32);
    if (xtensaMatch !== null) return xtensaMatch;
  }
  return nonMmioClassification("other", "unclassified");
};

/** Create a bounded per-scan memoizing constant classifier. */
export const createConstantClassifier = (context: {
  readonly isa: FirmwareLiteralPoolIsa;
  readonly baseAddress: number;
  readonly fileBytes: number;
  readonly svdProfile: SvdPeripheralProfile;
}): ((value: number) => ConstantClassification) => {
  const cache = new Map<number, ConstantClassification>();
  return (value: number): ConstantClassification => {
    const u32 = value >>> 0;
    const hit = cache.get(u32);
    if (hit !== undefined) return hit;
    const computed = classifyLoadedConstant({
      value: u32,
      isa: context.isa,
      baseAddress: context.baseAddress,
      fileBytes: context.fileBytes,
      svdProfile: context.svdProfile,
    });
    if (cache.size >= CLASSIFICATION_CACHE_CAPACITY) cache.clear();
    cache.set(u32, computed);
    return computed;
  };
};
