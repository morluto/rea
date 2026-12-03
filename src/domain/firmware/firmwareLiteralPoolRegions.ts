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
  MAX_LITERAL_POOL_SVD_XML_NODES,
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

type SvdRegItemTemplate =
  | {
      readonly kind: "register";
      readonly name: string | null;
      readonly relOffset: number;
      readonly ownSizeBits: number | null;
      readonly dim: number | null;
      readonly dimIncrement: number | null;
      readonly expandedFrames: bigint;
    }
  | {
      readonly kind: "cluster";
      readonly name: string | null;
      readonly relOffset: number;
      readonly ownSizeBits: number | null;
      readonly dim: number;
      readonly dimIncrement: number;
      readonly children: readonly SvdRegItemTemplate[];
      readonly expandedFrames: bigint;
    };

interface RawSvdPeripheral {
  readonly name: string;
  readonly baseAddress: number;
  readonly derivedFrom: string | null;
  readonly ownSizeBits: number | null;
  readonly ownBlocks: readonly RelativeSpanDescriptor[];
  readonly ownRegTemplates: readonly SvdRegItemTemplate[] | null;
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

const stripLeadingZeros = (digits: string): string => {
  let idx = 0;
  while (idx < digits.length - 1 && digits.charCodeAt(idx) === 0x30) {
    idx += 1;
  }
  return digits.slice(idx);
};

const parseUnsigned32 = (raw: string): number | null => {
  const normalized = raw.trim();
  let parsed = Number.NaN;
  if (/^0x[0-9a-fA-F]+$/u.test(normalized)) {
    const sig = stripLeadingZeros(normalized.slice(2));
    if (sig.length > 8) return null;
    parsed = Number.parseInt(sig, 16);
  } else if (/^[0-9]+$/u.test(normalized)) {
    const sig = stripLeadingZeros(normalized);
    if (sig.length > 10) return null;
    parsed = Number.parseInt(sig, 10);
  }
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

const parseRegisterTemplate = (regEl: Element): SvdRegItemTemplate | null => {
  const offsetText = trimmedText(xmlFirstChildNamed(regEl, "addressOffset"));
  if (offsetText === null) return null;
  const relOffset = parseUnsigned32(offsetText);
  if (relOffset === null) return null;
  const name = trimmedText(xmlFirstChildNamed(regEl, "name"));
  const ownSizeText = trimmedText(xmlFirstChildNamed(regEl, "size"));
  const ownSizeBits =
    ownSizeText !== null ? parseUnsigned32(ownSizeText) : null;
  if (ownSizeText !== null && (ownSizeBits === null || ownSizeBits === 0)) {
    return null;
  }
  const dimText = trimmedText(xmlFirstChildNamed(regEl, "dim"));
  if (dimText === null) {
    return {
      kind: "register",
      name,
      relOffset,
      ownSizeBits,
      dim: null,
      dimIncrement: null,
      expandedFrames: 1n,
    };
  }
  const dim = parseUnsigned32(dimText);
  if (dim === null || dim === 0) return null;
  const incText = trimmedText(xmlFirstChildNamed(regEl, "dimIncrement"));
  const dimIncrement = incText !== null ? parseUnsigned32(incText) : null;
  if (incText !== null && (dimIncrement === null || dimIncrement === 0)) {
    return null;
  }
  return {
    kind: "register",
    name,
    relOffset,
    ownSizeBits,
    dim,
    dimIncrement,
    expandedFrames: 1n,
  };
};

interface SvdCooperativeCursor {
  // not-an-allowance: cooperative step counter for SVD XML template parsing and expansion
  stepsSinceYield: number;
}

interface TemplateBuildFrame {
  readonly el: Element;
  readonly isRoot: boolean;
  readonly name: string | null;
  readonly relOffset: number;
  readonly ownSizeBits: number | null;
  readonly dim: number;
  readonly dimIncrement: number;
  readonly parentChildren: SvdRegItemTemplate[];
  entered: boolean;
  readonly parsedChildren: SvdRegItemTemplate[];
}

function* parseRegisterTemplatesSteps(
  registersEl: Element,
  cursor: SvdCooperativeCursor,
): Generator<"step", readonly SvdRegItemTemplate[], void> {
  const rootChildren: SvdRegItemTemplate[] = [];
  const stack: TemplateBuildFrame[] = [
    {
      el: registersEl,
      isRoot: true,
      name: null,
      relOffset: 0,
      ownSizeBits: null,
      dim: 1,
      dimIncrement: 0,
      parentChildren: rootChildren,
      entered: false,
      parsedChildren: rootChildren,
    },
  ];

  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const frame = stack[stack.length - 1]!;
    if (!frame.entered) {
      frame.entered = true;
      const pendingSubframes: TemplateBuildFrame[] = [];
      for (
        let node = frame.el.firstChild;
        node !== null;
        node = node.nextSibling
      ) {
        cursor.stepsSinceYield += 1;
        if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
          cursor.stepsSinceYield = 0;
          yield "step";
        }
        if (node.nodeType !== 1) continue;
        const child = node as Element;
        if (child.localName === "register") {
          const reg = parseRegisterTemplate(child);
          if (reg !== null) frame.parsedChildren.push(reg);
          continue;
        }
        if (child.localName !== "cluster") continue;
        const offsetText = trimmedText(
          xmlFirstChildNamed(child, "addressOffset"),
        );
        if (offsetText === null) continue;
        const clusterOffset = parseUnsigned32(offsetText);
        if (clusterOffset === null) continue;
        const ownSizeText = trimmedText(xmlFirstChildNamed(child, "size"));
        const ownSizeBits =
          ownSizeText !== null ? parseUnsigned32(ownSizeText) : null;
        if (
          ownSizeText !== null &&
          (ownSizeBits === null || ownSizeBits === 0)
        ) {
          continue;
        }
        const dimText = trimmedText(xmlFirstChildNamed(child, "dim"));
        let dim = 1;
        let dimIncrement = 0;
        if (dimText !== null) {
          const parsedDim = parseUnsigned32(dimText);
          const incText = trimmedText(
            xmlFirstChildNamed(child, "dimIncrement"),
          );
          const parsedInc = incText !== null ? parseUnsigned32(incText) : null;
          if (
            parsedDim === null ||
            parsedDim === 0 ||
            parsedInc === null ||
            parsedInc === 0
          ) {
            continue;
          }
          dim = parsedDim;
          dimIncrement = parsedInc;
        }
        pendingSubframes.push({
          el: child,
          isRoot: false,
          name: trimmedText(xmlFirstChildNamed(child, "name")),
          relOffset: clusterOffset,
          ownSizeBits,
          dim,
          dimIncrement,
          parentChildren: frame.parsedChildren,
          entered: false,
          parsedChildren: [],
        });
      }
      for (let i = pendingSubframes.length - 1; i >= 0; i -= 1) {
        stack.push(pendingSubframes[i]!);
      }
      continue;
    }

    stack.pop();
    if (frame.isRoot || frame.parsedChildren.length === 0) continue;
    let childFrames = 0n;
    for (const c of frame.parsedChildren) {
      childFrames += c.expandedFrames;
    }
    const dimBig = BigInt(frame.dim);
    frame.parentChildren.push({
      kind: "cluster",
      name: frame.name,
      relOffset: frame.relOffset,
      ownSizeBits: frame.ownSizeBits,
      dim: frame.dim,
      dimIncrement: frame.dimIncrement,
      children: frame.parsedChildren,
      expandedFrames: dimBig * (1n + childFrames),
    });
  }
  return rootChildren;
}

interface PersistentRegNode {
  readonly ownerId: number;
  readonly key: string;
  height: number;
  item: SvdRegItemTemplate;
  left: PersistentRegNode | null;
  right: PersistentRegNode | null;
  totalFrames: bigint;
}

interface SvdTreeBudget {
  readonly maxNodes: bigint;
  allocatedNodes: bigint;
  memoizedFrames: bigint;
  nextOwnerId: number;
}

const avlHeight = (node: PersistentRegNode | null): number =>
  node === null ? 0 : node.height;

const syncAvlNode = (node: PersistentRegNode): PersistentRegNode => {
  const hl = avlHeight(node.left);
  const hr = avlHeight(node.right);
  node.height = (hl > hr ? hl : hr) + 1;
  node.totalFrames =
    node.item.expandedFrames +
    (node.left?.totalFrames ?? 0n) +
    (node.right?.totalFrames ?? 0n);
  return node;
};

const ownAvlNode = (
  node: PersistentRegNode,
  ownerId: number,
  budget: SvdTreeBudget,
): PersistentRegNode | null => {
  if (node.ownerId === ownerId) return node;
  if (budget.allocatedNodes + 1n > budget.maxNodes) return null;
  budget.allocatedNodes += 1n;
  return {
    ownerId,
    key: node.key,
    height: node.height,
    item: node.item,
    left: node.left,
    right: node.right,
    totalFrames: node.totalFrames,
  };
};

const rotateAvlRight = (
  y: PersistentRegNode,
  ownerId: number,
  budget: SvdTreeBudget,
): PersistentRegNode | null => {
  const x = ownAvlNode(y.left!, ownerId, budget);
  if (x === null) return null;
  y.left = x.right;
  syncAvlNode(y);
  x.right = y;
  return syncAvlNode(x);
};

const rotateAvlLeft = (
  x: PersistentRegNode,
  ownerId: number,
  budget: SvdTreeBudget,
): PersistentRegNode | null => {
  const y = ownAvlNode(x.right!, ownerId, budget);
  if (y === null) return null;
  x.right = y.left;
  syncAvlNode(x);
  y.left = x;
  return syncAvlNode(y);
};

const rebalanceAvlNode = (
  node: PersistentRegNode,
  ownerId: number,
  budget: SvdTreeBudget,
): PersistentRegNode | null => {
  syncAvlNode(node);
  const balance = avlHeight(node.left) - avlHeight(node.right);
  if (balance > 1) {
    const left = node.left!;
    if (avlHeight(left.left) < avlHeight(left.right)) {
      const ownedLeft = ownAvlNode(left, ownerId, budget);
      if (ownedLeft === null) return null;
      const rotated = rotateAvlLeft(ownedLeft, ownerId, budget);
      if (rotated === null) return null;
      node.left = rotated;
    }
    return rotateAvlRight(node, ownerId, budget);
  }
  if (balance < -1) {
    const right = node.right!;
    if (avlHeight(right.right) < avlHeight(right.left)) {
      const ownedRight = ownAvlNode(right, ownerId, budget);
      if (ownedRight === null) return null;
      const rotated = rotateAvlRight(ownedRight, ownerId, budget);
      if (rotated === null) return null;
      node.right = rotated;
    }
    return rotateAvlLeft(node, ownerId, budget);
  }
  return node;
};

const upsertRegNode = (
  node: PersistentRegNode | null,
  key: string,
  item: SvdRegItemTemplate,
  ownerId: number,
  budget: SvdTreeBudget,
): PersistentRegNode | null => {
  if (node === null) {
    if (budget.allocatedNodes + 1n > budget.maxNodes) return null;
    budget.allocatedNodes += 1n;
    return {
      ownerId,
      key,
      height: 1,
      item,
      left: null,
      right: null,
      totalFrames: item.expandedFrames,
    };
  }
  const owned = ownAvlNode(node, ownerId, budget);
  if (owned === null) return null;
  if (key === owned.key) {
    owned.item = item;
    return syncAvlNode(owned);
  }
  if (key < owned.key) {
    const nextLeft = upsertRegNode(owned.left, key, item, ownerId, budget);
    if (nextLeft === null) return null;
    owned.left = nextLeft;
  } else {
    const nextRight = upsertRegNode(owned.right, key, item, ownerId, budget);
    if (nextRight === null) return null;
    owned.right = nextRight;
  }
  return rebalanceAvlNode(owned, ownerId, budget);
};

interface ResolvedPeripheralLayout {
  readonly kind: "empty" | "blocks" | "registers";
  readonly effectiveDefaultBits: number | null;
  readonly blocks: readonly RelativeSpanDescriptor[];
  readonly regTree: PersistentRegNode | null;
}

const makeEmptyLayout = (
  defaultBits: number | null,
): ResolvedPeripheralLayout => ({
  kind: "empty",
  effectiveDefaultBits: defaultBits,
  blocks: [],
  regTree: null,
});

interface UnnamedSlotCounter {
  // not-an-allowance: monotonic synthetic key counter for unnamed SVD elements
  nextId: number;
}

const MAX_MEASURABLE_SVD_WORK = BigInt(MAX_LITERAL_POOL_SVD_XML_NODES) + 1n;

function* resolvePeripheralLayoutSteps(
  startName: string,
  byName: ReadonlyMap<string, RawSvdPeripheral>,
  deviceDefaultBits: number | null,
  memo: Map<string, ResolvedPeripheralLayout>,
  unnamedCounter: UnnamedSlotCounter,
  treeBudget: SvdTreeBudget,
  cursor: SvdCooperativeCursor,
): Generator<"step", ResolvedPeripheralLayout | null, void> {
  const existing = memo.get(startName);
  if (existing !== undefined) return existing;

  const chain: RawSvdPeripheral[] = [];
  const inChain = new Set<string>();
  let current: string | null = startName;
  let baseLayout: ResolvedPeripheralLayout = makeEmptyLayout(deviceDefaultBits);

  while (current !== null) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const cached = memo.get(current);
    if (cached !== undefined) {
      baseLayout = cached;
      break;
    }
    if (inChain.has(current)) {
      baseLayout = makeEmptyLayout(deviceDefaultBits);
      break;
    }
    const entry = byName.get(current);
    if (entry === undefined) {
      baseLayout = makeEmptyLayout(deviceDefaultBits);
      break;
    }
    chain.push(entry);
    inChain.add(current);
    current = entry.derivedFrom;
  }

  let running = baseLayout;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const node = chain[i]!;
    const effectiveDefaultBits =
      node.ownSizeBits ?? running.effectiveDefaultBits ?? deviceDefaultBits;
    let next: ResolvedPeripheralLayout;
    if (node.ownBlocks.length > 0) {
      next = {
        kind: "blocks",
        effectiveDefaultBits,
        blocks: node.ownBlocks,
        regTree: null,
      };
    } else if (node.ownRegTemplates !== null) {
      let regTree = running.kind === "registers" ? running.regTree : null;
      const ownerId = (treeBudget.nextOwnerId += 1);
      for (let t = 0; t < node.ownRegTemplates.length; t += 1) {
        cursor.stepsSinceYield += 1;
        if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
          cursor.stepsSinceYield = 0;
          yield "step";
        }
        const tmpl = node.ownRegTemplates[t]!;
        const key =
          tmpl.name !== null
            ? `N:${tmpl.name}`
            : `U:${String((unnamedCounter.nextId += 1))}`;
        const updatedTree = upsertRegNode(
          regTree,
          key,
          tmpl,
          ownerId,
          treeBudget,
        );
        if (updatedTree === null) return null;
        regTree = updatedTree;
      }
      next = {
        kind: "registers",
        effectiveDefaultBits,
        blocks: [],
        regTree,
      };
    } else if (running.kind === "blocks") {
      next = {
        kind: "blocks",
        effectiveDefaultBits,
        blocks: running.blocks,
        regTree: null,
      };
    } else if (running.kind === "registers") {
      next = {
        kind: "registers",
        effectiveDefaultBits,
        blocks: [],
        regTree: running.regTree,
      };
    } else {
      next = makeEmptyLayout(effectiveDefaultBits);
    }
    if (next.kind === "blocks") {
      treeBudget.memoizedFrames += BigInt(next.blocks.length);
    } else if (next.kind === "registers" && next.regTree !== null) {
      treeBudget.memoizedFrames += next.regTree.totalFrames;
    }
    if (treeBudget.memoizedFrames >= MAX_MEASURABLE_SVD_WORK) {
      return null;
    }
    memo.set(node.name, next);
    running = next;
  }
  return running;
}

const registerTemplateIntervals = (
  item: Extract<SvdRegItemTemplate, { readonly kind: "register" }>,
  defaultBits: number | null,
): bigint => {
  const bitWidth = item.ownSizeBits ?? defaultBits;
  if (bitWidth === null || bitWidth === 0) return 0n;
  const singleBytes = Math.ceil(bitWidth / 8);
  if (singleBytes <= 0) return 0n;
  if (item.dim === null) return 1n;
  const inc = item.dimIncrement ?? singleBytes;
  if (inc < singleBytes) return 0n;
  return inc === singleBytes ? 1n : BigInt(item.dim);
};

function* measureTemplateIntervalsSteps(
  item: SvdRegItemTemplate,
  defaultBits: number | null,
  cache: WeakMap<SvdRegItemTemplate, Map<number, bigint>>,
  cursor: SvdCooperativeCursor,
): Generator<"step", bigint, void> {
  if (item.kind === "register") {
    return registerTemplateIntervals(item, defaultBits);
  }
  const bitsKey = defaultBits ?? 0;
  const cached = cache.get(item)?.get(bitsKey);
  if (cached !== undefined) return cached;

  interface ClusterMeasureFrame {
    readonly cluster: Extract<SvdRegItemTemplate, { readonly kind: "cluster" }>;
    readonly bits: number | null;
    entered: boolean;
  }
  const stack: ClusterMeasureFrame[] = [
    { cluster: item, bits: defaultBits, entered: false },
  ];
  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const top = stack[stack.length - 1]!;
    const effBits = top.cluster.ownSizeBits ?? top.bits;
    const topKey = top.bits ?? 0;
    if (cache.get(top.cluster)?.has(topKey) === true) {
      stack.pop();
      continue;
    }
    if (!top.entered) {
      top.entered = true;
      for (let i = top.cluster.children.length - 1; i >= 0; i -= 1) {
        const ch = top.cluster.children[i]!;
        if (ch.kind === "cluster") {
          const chKey = effBits ?? 0;
          if (cache.get(ch)?.has(chKey) !== true) {
            stack.push({ cluster: ch, bits: effBits, entered: false });
          }
        }
      }
      continue;
    }
    stack.pop();
    let childSum = 0n;
    for (const ch of top.cluster.children) {
      cursor.stepsSinceYield += 1;
      if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
        cursor.stepsSinceYield = 0;
        yield "step";
      }
      if (ch.kind === "register") {
        childSum += registerTemplateIntervals(ch, effBits);
      } else {
        childSum += cache.get(ch)!.get(effBits ?? 0)!;
      }
    }
    let byBits = cache.get(top.cluster);
    if (byBits === undefined) {
      byBits = new Map<number, bigint>();
      cache.set(top.cluster, byBits);
    }
    byBits.set(topKey, BigInt(top.cluster.dim) * childSum);
  }
  return cache.get(item)!.get(bitsKey)!;
}

function* measureRegTreeIntervalsSteps(
  root: PersistentRegNode | null,
  defaultBits: number | null,
  treeCache: WeakMap<PersistentRegNode, Map<number, bigint>>,
  itemCache: WeakMap<SvdRegItemTemplate, Map<number, bigint>>,
  cursor: SvdCooperativeCursor,
): Generator<"step", bigint, void> {
  if (root === null) return 0n;
  const bitsKey = defaultBits ?? 0;
  const existing = treeCache.get(root)?.get(bitsKey);
  if (existing !== undefined) return existing;

  const stack: { readonly node: PersistentRegNode; entered: boolean }[] = [
    { node: root, entered: false },
  ];
  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const top = stack[stack.length - 1]!;
    if (treeCache.get(top.node)?.has(bitsKey) === true) {
      stack.pop();
      continue;
    }
    if (!top.entered) {
      top.entered = true;
      if (
        top.node.right !== null &&
        treeCache.get(top.node.right)?.has(bitsKey) !== true
      ) {
        stack.push({ node: top.node.right, entered: false });
      }
      if (
        top.node.left !== null &&
        treeCache.get(top.node.left)?.has(bitsKey) !== true
      ) {
        stack.push({ node: top.node.left, entered: false });
      }
      continue;
    }
    stack.pop();
    const ownIntervals = yield* measureTemplateIntervalsSteps(
      top.node.item,
      defaultBits,
      itemCache,
      cursor,
    );
    const leftIntervals =
      top.node.left === null ? 0n : treeCache.get(top.node.left)!.get(bitsKey)!;
    const rightIntervals =
      top.node.right === null
        ? 0n
        : treeCache.get(top.node.right)!.get(bitsKey)!;
    let byBits = treeCache.get(top.node);
    if (byBits === undefined) {
      byBits = new Map<number, bigint>();
      treeCache.set(top.node, byBits);
    }
    byBits.set(bitsKey, ownIntervals + leftIntervals + rightIntervals);
  }
  return treeCache.get(root)!.get(bitsKey)!;
}

function* collectRegTreeTemplatesSteps(
  root: PersistentRegNode | null,
  cursor: SvdCooperativeCursor,
): Generator<"step", SvdRegItemTemplate[], void> {
  if (root === null) return [];
  const items: SvdRegItemTemplate[] = [];
  const stack: PersistentRegNode[] = [];
  let cur: PersistentRegNode | null = root;
  while (cur !== null || stack.length > 0) {
    while (cur !== null) {
      cursor.stepsSinceYield += 1;
      if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
        cursor.stepsSinceYield = 0;
        yield "step";
      }
      stack.push(cur);
      cur = cur.left;
    }
    const popped = stack.pop()!;
    items.push(popped.item);
    cur = popped.right;
  }
  return items;
}

interface TemplateExpandFrame {
  readonly items: readonly SvdRegItemTemplate[];
  readonly baseOffset: number;
  readonly defaultBits: number | null;
}

function* materializeRegTemplatesSteps(
  rootTemplates: readonly SvdRegItemTemplate[],
  rootDefaultBits: number | null,
  cursor: SvdCooperativeCursor,
): Generator<"step", RelativeSpanDescriptor[], void> {
  if (rootTemplates.length === 0) return [];
  const descriptors: RelativeSpanDescriptor[] = [];
  const stack: TemplateExpandFrame[] = [
    { items: rootTemplates, baseOffset: 0, defaultBits: rootDefaultBits },
  ];

  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const frame = stack.pop()!;
    for (let i = frame.items.length - 1; i >= 0; i -= 1) {
      cursor.stepsSinceYield += 1;
      if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
        cursor.stepsSinceYield = 0;
        yield "step";
      }
      const item = frame.items[i]!;
      if (item.kind === "register") {
        const offset = frame.baseOffset + item.relOffset;
        if (offset > 0xffff_ffff) continue;
        const bitWidth = item.ownSizeBits ?? frame.defaultBits;
        if (bitWidth === null || bitWidth === 0) continue;
        const singleBytes = Math.ceil(bitWidth / 8);
        if (singleBytes <= 0) continue;
        if (item.dim === null) {
          descriptors.push({ offset, size: singleBytes, count: 1, stride: 0 });
          continue;
        }
        const inc = item.dimIncrement ?? singleBytes;
        if (inc < singleBytes) continue;
        if (inc === singleBytes) {
          descriptors.push({
            offset,
            size: Math.min(0x1_0000_0000, item.dim * singleBytes),
            count: 1,
            stride: 0,
          });
        } else {
          descriptors.push({
            offset,
            size: singleBytes,
            count: item.dim,
            stride: inc,
          });
        }
        continue;
      }

      const clusterBits = item.ownSizeBits ?? frame.defaultBits;
      for (let idx = item.dim - 1; idx >= 0; idx -= 1) {
        cursor.stepsSinceYield += 1;
        if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
          cursor.stepsSinceYield = 0;
          yield "step";
        }
        const instBase =
          frame.baseOffset + item.relOffset + idx * item.dimIncrement;
        if (instBase <= 0xffff_ffff) {
          stack.push({
            items: item.children,
            baseOffset: instBase,
            defaultBits: clusterBits,
          });
        }
      }
    }
  }
  return descriptors;
}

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
  cursor: SvdCooperativeCursor,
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

  for (
    let node = peripheralsEl.firstChild;
    node !== null;
    node = node.nextSibling
  ) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    if (node.nodeType !== 1) continue;
    const periphEl = node as Element;
    if (periphEl.localName !== "peripheral") continue;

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

    const sizeText = trimmedText(xmlFirstChildNamed(periphEl, "size"));
    const ownSizeBits = sizeText !== null ? parseUnsigned32(sizeText) : null;
    const ownBlocks = extractAddressBlockDescriptors(periphEl);
    let ownRegTemplates: readonly SvdRegItemTemplate[] | null = null;
    if (ownBlocks.length === 0) {
      const registersEl = xmlFirstChildNamed(periphEl, "registers");
      if (registersEl !== undefined) {
        ownRegTemplates = yield* parseRegisterTemplatesSteps(
          registersEl,
          cursor,
        );
      }
    }

    const entry: RawSvdPeripheral = {
      name,
      baseAddress,
      derivedFrom,
      ownSizeBits,
      ownBlocks,
      ownRegTemplates,
    };
    rawEntries.push(entry);
    byName.set(name, entry);
  }
  return ok({ rawEntries, byName });
}

function* expandSvdIntervalsSteps(
  rawEntries: readonly RawSvdPeripheral[],
  memo: ReadonlyMap<string, ResolvedPeripheralLayout>,
  cursor: SvdCooperativeCursor,
): Generator<"step", SvdAddressInterval[], void> {
  const intervals: SvdAddressInterval[] = [];

  for (const entry of rawEntries) {
    const resolved = memo.get(entry.name);
    if (resolved === undefined) continue;
    let descriptors: readonly RelativeSpanDescriptor[] = [];
    if (resolved.kind === "blocks") {
      descriptors = resolved.blocks;
    } else if (resolved.kind === "registers" && resolved.regTree !== null) {
      const mergedTemplates = yield* collectRegTreeTemplatesSteps(
        resolved.regTree,
        cursor,
      );
      descriptors = yield* materializeRegTemplatesSteps(
        mergedTemplates,
        resolved.effectiveDefaultBits,
        cursor,
      );
    }
    for (const desc of descriptors) {
      for (let idx = 0; idx < desc.count; idx += 1) {
        cursor.stepsSinceYield += 1;
        if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
          cursor.stepsSinceYield = 0;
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

function* measurePeripheralWorkSteps(
  rawEntries: readonly RawSvdPeripheral[],
  byName: ReadonlyMap<string, RawSvdPeripheral>,
  deviceDefaultBits: number | null,
  memo: Map<string, ResolvedPeripheralLayout>,
  unnamedCounter: { nextId: number },
  treeBudget: SvdTreeBudget,
  cursor: SvdCooperativeCursor,
): Generator<
  "step",
  { readonly totalRequired: bigint; readonly cappedAtCeiling: boolean },
  void
> {
  const treeIntervalCache = new WeakMap<
    PersistentRegNode,
    Map<number, bigint>
  >();
  const itemIntervalCache = new WeakMap<
    SvdRegItemTemplate,
    Map<number, bigint>
  >();
  let totalFrames = 0n;
  let totalIntervals = 0n;

  for (let i = 0; i < rawEntries.length; i += 1) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const resolved = yield* resolvePeripheralLayoutSteps(
      rawEntries[i]!.name,
      byName,
      deviceDefaultBits,
      memo,
      unnamedCounter,
      treeBudget,
      cursor,
    );
    if (resolved === null) {
      const lowerBound =
        treeBudget.memoizedFrames > treeBudget.maxNodes
          ? treeBudget.memoizedFrames
          : treeBudget.maxNodes + 1n;
      return {
        totalRequired: lowerBound,
        cappedAtCeiling: true,
      };
    }
    if (resolved.kind === "blocks") {
      totalIntervals += BigInt(resolved.blocks.length);
    } else if (resolved.kind === "registers" && resolved.regTree !== null) {
      totalFrames += resolved.regTree.totalFrames;
      totalIntervals += yield* measureRegTreeIntervalsSteps(
        resolved.regTree,
        resolved.effectiveDefaultBits,
        treeIntervalCache,
        itemIntervalCache,
        cursor,
      );
    }
    if (
      totalFrames >= MAX_MEASURABLE_SVD_WORK ||
      totalIntervals >= MAX_MEASURABLE_SVD_WORK
    ) {
      return {
        totalRequired:
          totalFrames > totalIntervals ? totalFrames : totalIntervals,
        cappedAtCeiling: true,
      };
    }
  }

  return {
    totalRequired: totalFrames > totalIntervals ? totalFrames : totalIntervals,
    cappedAtCeiling: false,
  };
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

  const cursor: SvdCooperativeCursor = { stepsSinceYield: 0 };
  const rawResult = yield* collectRawSvdPeripheralsSteps(peripheralsEl, cursor);
  if (!rawResult.ok) return rawResult;
  const { rawEntries, byName } = rawResult.value;
  const memo = new Map<string, ResolvedPeripheralLayout>();
  const unnamedCounter = { nextId: 0 };
  const treeBudget: SvdTreeBudget = {
    maxNodes: BigInt(maxSvdNodes),
    allocatedNodes: 0n,
    memoizedFrames: 0n,
    // not-an-allowance: monotonic generation identifier for persistent AVL copy-on-write
    nextOwnerId: 0,
  };

  const { totalRequired, cappedAtCeiling } = yield* measurePeripheralWorkSteps(
    rawEntries,
    byName,
    deviceDefaultBits,
    memo,
    unnamedCounter,
    treeBudget,
    cursor,
  );
  if (totalRequired > BigInt(maxSvdNodes)) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml peripheral inheritance and register clusters expand to ${cappedAtCeiling ? "at least " : ""}${String(totalRequired)} items, exceeding max_svd_nodes (${String(maxSvdNodes)}).`,
        {
          name: "max_svd_nodes",
          maximum: maxSvdNodes,
          ...(cappedAtCeiling ? {} : { required: Number(totalRequired) }),
        },
      ),
    );
  }

  const intervals = yield* expandSvdIntervalsSteps(rawEntries, memo, cursor);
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
