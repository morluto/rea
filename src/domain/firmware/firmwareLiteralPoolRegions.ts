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
  DEFAULT_SVD_XML_NODES,
  formatHexAddress,
  MAX_SVD_XML_NODES,
  type FirmwareLiteralPoolArchitecture,
  type FirmwareMmioRegionKind,
} from "./firmwareMmio.js";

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
  readonly regionKind: FirmwareMmioRegionKind;
  /** Competing equal-width CMSIS-SVD peripherals cover the constant, so none is named. */
  readonly svdAmbiguous: boolean;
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
      readonly derivedFrom: string | null;
      readonly relOffset: number;
      readonly ownSizeBits: number | null;
      readonly dim: number | null;
      readonly dimIncrement: number | null;
      readonly dimIndex: string | null;
      readonly expandedFrames: bigint;
      readonly hasDerivedRef: boolean;
    }
  | {
      readonly kind: "cluster";
      readonly name: string | null;
      readonly derivedFrom: string | null;
      readonly relOffset: number;
      readonly ownSizeBits: number | null;
      readonly dim: number;
      readonly dimIncrement: number;
      readonly dimIndex: string | null;
      readonly children: readonly SvdRegItemTemplate[];
      readonly expandedFrames: bigint;
      readonly hasDerivedRef: boolean;
    };

interface RawSvdPeripheral {
  readonly name: string;
  readonly baseAddress: number;
  readonly derivedFrom: string | null;
  readonly ownSizeBits: number | null;
  readonly hasDeclaredBlocks: boolean;
  readonly ownBlocks: readonly RelativeSpanDescriptor[];
  readonly ownRegTemplates: readonly SvdRegItemTemplate[] | null;
}

const CLASSIFICATION_CACHE_CAPACITY = 65_536;
const SVD_COOPERATIVE_STEP = 16_384;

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

const trimmedAttrCaseInsensitive = (
  element: Element,
  attrLower: string,
): string | null => {
  for (let i = 0; i < element.attributes.length; i += 1) {
    const attr = element.attributes.item(i);
    if (attr === null) continue;
    if ((attr.localName ?? attr.name).toLowerCase() === attrLower) {
      const trimmed = attr.value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
};

const parseRegisterTemplate = (regEl: Element): SvdRegItemTemplate | null => {
  const offsetText = trimmedText(xmlFirstChildNamed(regEl, "addressOffset"));
  if (offsetText === null) return null;
  const relOffset = parseUnsigned32(offsetText);
  if (relOffset === null) return null;
  const name = trimmedText(xmlFirstChildNamed(regEl, "name"));
  const derivedFrom = trimmedAttrCaseInsensitive(regEl, "derivedfrom");
  const ownSizeText = trimmedText(xmlFirstChildNamed(regEl, "size"));
  const ownSizeBits =
    ownSizeText !== null ? parseUnsigned32(ownSizeText) : null;
  if (ownSizeText !== null && (ownSizeBits === null || ownSizeBits === 0)) {
    return null;
  }
  const dimText = trimmedText(xmlFirstChildNamed(regEl, "dim"));
  const dimIndex = trimmedText(xmlFirstChildNamed(regEl, "dimIndex"));
  if (dimText === null) {
    return {
      kind: "register",
      name,
      derivedFrom,
      relOffset,
      ownSizeBits,
      dim: null,
      dimIncrement: null,
      dimIndex: null,
      expandedFrames: 1n,
      hasDerivedRef: derivedFrom !== null,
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
    derivedFrom,
    relOffset,
    ownSizeBits,
    dim,
    dimIncrement,
    dimIndex,
    expandedFrames: 1n,
    hasDerivedRef: derivedFrom !== null,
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
  readonly derivedFrom: string | null;
  readonly relOffset: number;
  readonly ownSizeBits: number | null;
  readonly dim: number;
  readonly dimIncrement: number;
  readonly dimIndex: string | null;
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
      derivedFrom: null,
      relOffset: 0,
      ownSizeBits: null,
      dim: 1,
      dimIncrement: 0,
      dimIndex: null,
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
        const dimIndex = trimmedText(xmlFirstChildNamed(child, "dimIndex"));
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
          derivedFrom: trimmedAttrCaseInsensitive(child, "derivedfrom"),
          relOffset: clusterOffset,
          ownSizeBits,
          dim,
          dimIncrement,
          dimIndex: dimText !== null ? dimIndex : null,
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
    if (
      frame.isRoot ||
      (frame.parsedChildren.length === 0 && frame.derivedFrom === null)
    ) {
      continue;
    }
    let childFrames = 0n;
    let childHasDerived = frame.derivedFrom !== null;
    for (const c of frame.parsedChildren) {
      childFrames += c.expandedFrames;
      if (c.hasDerivedRef) childHasDerived = true;
    }
    const dimBig = BigInt(frame.dim);
    frame.parentChildren.push({
      kind: "cluster",
      name: frame.name,
      derivedFrom: frame.derivedFrom,
      relOffset: frame.relOffset,
      ownSizeBits: frame.ownSizeBits,
      dim: frame.dim,
      dimIncrement: frame.dimIncrement,
      dimIndex: frame.dimIndex,
      children: frame.parsedChildren,
      expandedFrames: dimBig * (1n + childFrames),
      hasDerivedRef: childHasDerived,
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
  hasDerivedRef: boolean;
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
  node.hasDerivedRef =
    node.item.hasDerivedRef ||
    (node.left?.hasDerivedRef ?? false) ||
    (node.right?.hasDerivedRef ?? false);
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
    hasDerivedRef: node.hasDerivedRef,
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
      hasDerivedRef: item.hasDerivedRef,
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
  readonly effectiveDefaultBits: number | null;
  readonly blocks: readonly RelativeSpanDescriptor[];
  readonly regTree: PersistentRegNode | null;
}

const makeEmptyLayout = (
  defaultBits: number | null,
): ResolvedPeripheralLayout => ({
  effectiveDefaultBits: defaultBits,
  blocks: [],
  regTree: null,
});

interface UnnamedSlotCounter {
  // not-an-allowance: monotonic synthetic key counter for unnamed SVD elements
  nextId: number;
}

const MAX_MEASURABLE_SVD_WORK = BigInt(MAX_SVD_XML_NODES) + 1n;
const MAX_SVD_DERIVED_ITEM_DEPTH = 64;
const MAX_INDEXED_DIM_LOOKUP_COUNT = 1_024;

const expandTemplateDimTokens = (
  dim: number,
  dimIndexRaw: string | null,
): string[] => {
  if (dimIndexRaw !== null && dimIndexRaw.length > 0) {
    if (dimIndexRaw.includes(",")) {
      const parts = dimIndexRaw.split(",", dim + 1);
      if (parts.length === dim) return parts.map((p) => p.trim());
    }
    const numMatch = /^(\d+)-(\d+)$/u.exec(dimIndexRaw.trim());
    if (numMatch?.[1] && numMatch[2]) {
      const start = Number(numMatch[1]);
      const end = Number(numMatch[2]);
      if (end >= start && end - start + 1 === dim) {
        return Array.from({ length: dim }, (_, i) => String(start + i));
      }
    }
    const alphaMatch = /^([A-Za-z])-([A-Za-z])$/u.exec(dimIndexRaw.trim());
    if (alphaMatch?.[1] && alphaMatch[2]) {
      const start = alphaMatch[1].codePointAt(0)!;
      const end = alphaMatch[2].codePointAt(0)!;
      if (end >= start && end - start + 1 === dim) {
        return Array.from({ length: dim }, (_, i) =>
          String.fromCodePoint(start + i),
        );
      }
    }
  }
  return Array.from({ length: dim }, (_, i) => String(i));
};

const formatTemplateDimName = (rawName: string, token: string): string =>
  rawName.includes("%s")
    ? rawName.replaceAll("%s", () => token)
    : `${rawName}${token}`;

interface ScopeLookupHit {
  readonly item: SvdRegItemTemplate;
  readonly matchedExpandedInstance: boolean;
}

interface SvdDerivedItemResolverContext {
  readonly memo: ReadonlyMap<string, ResolvedPeripheralLayout>;
  readonly scopeIndexCache: WeakMap<
    readonly SvdRegItemTemplate[],
    ReadonlyMap<string, ScopeLookupHit>
  >;
  readonly treeDimIndexCache: WeakMap<
    PersistentRegNode,
    ReadonlyMap<string, ScopeLookupHit>
  >;
}

const findAvlItemExact = (
  root: PersistentRegNode | null,
  targetName: string,
): SvdRegItemTemplate | null => {
  const key = `N:${targetName}`;
  let cur = root;
  while (cur !== null) {
    if (key === cur.key) return cur.item;
    cur = key < cur.key ? cur.left : cur.right;
  }
  return null;
};

const buildScopeLookupMap = (
  items: readonly SvdRegItemTemplate[],
): ReadonlyMap<string, ScopeLookupHit> => {
  const map = new Map<string, ScopeLookupHit>();
  for (const item of items) {
    if (item.name === null) continue;
    if (!map.has(item.name)) {
      map.set(item.name, { item, matchedExpandedInstance: false });
    }
    const dimCount =
      item.kind === "register" ? item.dim : item.dim > 1 ? item.dim : null;
    if (
      dimCount !== null &&
      dimCount > 0 &&
      dimCount <= MAX_INDEXED_DIM_LOOKUP_COUNT
    ) {
      const tokens = expandTemplateDimTokens(dimCount, item.dimIndex);
      for (const token of tokens) {
        const expanded = formatTemplateDimName(item.name, token);
        if (!map.has(expanded)) {
          map.set(expanded, {
            item,
            matchedExpandedInstance: expanded !== item.name,
          });
        }
      }
    }
  }
  return map;
};

const lookupInScopeItems = (
  items: readonly SvdRegItemTemplate[],
  targetName: string,
  ctx: SvdDerivedItemResolverContext,
): ScopeLookupHit | null => {
  let index = ctx.scopeIndexCache.get(items);
  if (index === undefined) {
    index = buildScopeLookupMap(items);
    ctx.scopeIndexCache.set(items, index);
  }
  return index.get(targetName) ?? null;
};

const lookupInRegTree = (
  root: PersistentRegNode | null,
  targetName: string,
  ctx: SvdDerivedItemResolverContext,
): ScopeLookupHit | null => {
  if (root === null) return null;
  const exact = findAvlItemExact(root, targetName);
  if (exact !== null) {
    return { item: exact, matchedExpandedInstance: false };
  }
  let dimIndex = ctx.treeDimIndexCache.get(root);
  if (dimIndex === undefined) {
    const collected: SvdRegItemTemplate[] = [];
    const stack: PersistentRegNode[] = [];
    let cur: PersistentRegNode | null = root;
    while (cur !== null || stack.length > 0) {
      while (cur !== null) {
        stack.push(cur);
        cur = cur.left;
      }
      const popped = stack.pop()!;
      const dimCount =
        popped.item.kind === "register"
          ? popped.item.dim
          : popped.item.dim > 1
            ? popped.item.dim
            : null;
      if (
        dimCount !== null &&
        dimCount > 0 &&
        dimCount <= MAX_INDEXED_DIM_LOOKUP_COUNT
      ) {
        collected.push(popped.item);
      }
      cur = popped.right;
    }
    dimIndex = buildScopeLookupMap(collected);
    ctx.treeDimIndexCache.set(root, dimIndex);
  }
  return dimIndex.get(targetName) ?? null;
};

interface HopLookupResult {
  readonly hit: ScopeLookupHit;
  readonly nextScopeItems: readonly SvdRegItemTemplate[] | null;
  readonly nextPeripheral: ResolvedPeripheralLayout;
  readonly enclosingDefaultBits: number | null;
}

const lookupSingleDerivedHop = (
  ref: string,
  state: {
    readonly scopeItems: readonly SvdRegItemTemplate[] | null;
    readonly peripheral: ResolvedPeripheralLayout;
    readonly enclosingDefaultBits: number | null;
  },
  ctx: SvdDerivedItemResolverContext,
): HopLookupResult | null => {
  if (!ref.includes(".")) {
    if (state.scopeItems !== null) {
      const localHit = lookupInScopeItems(state.scopeItems, ref, ctx);
      if (localHit !== null) {
        return {
          hit: localHit,
          nextScopeItems: state.scopeItems,
          nextPeripheral: state.peripheral,
          enclosingDefaultBits: state.enclosingDefaultBits,
        };
      }
    }
    const rootHit = lookupInRegTree(state.peripheral.regTree, ref, ctx);
    if (rootHit === null) return null;
    return {
      hit: rootHit,
      nextScopeItems: null,
      nextPeripheral: state.peripheral,
      enclosingDefaultBits: state.peripheral.effectiveDefaultBits,
    };
  }

  const parts = ref.split(".").filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  let curPeripheral = state.peripheral;
  let curBits = state.enclosingDefaultBits;
  let curItems: readonly SvdRegItemTemplate[] | null = null;
  let startIdx = 0;

  const siblingHit =
    state.scopeItems !== null
      ? lookupInScopeItems(state.scopeItems, parts[0]!, ctx)
      : null;
  if (siblingHit !== null && siblingHit.item.kind === "cluster") {
    if (parts.length === 1) {
      return {
        hit: siblingHit,
        nextScopeItems: state.scopeItems,
        nextPeripheral: curPeripheral,
        enclosingDefaultBits: curBits,
      };
    }
    curBits = siblingHit.item.ownSizeBits ?? curBits;
    curItems = siblingHit.item.children;
    startIdx = 1;
  } else {
    const rootFirst = lookupInRegTree(curPeripheral.regTree, parts[0]!, ctx);
    if (rootFirst !== null && rootFirst.item.kind === "cluster") {
      if (parts.length === 1) {
        return {
          hit: rootFirst,
          nextScopeItems: null,
          nextPeripheral: curPeripheral,
          enclosingDefaultBits: curPeripheral.effectiveDefaultBits,
        };
      }
      curBits =
        rootFirst.item.ownSizeBits ?? curPeripheral.effectiveDefaultBits;
      curItems = rootFirst.item.children;
      startIdx = 1;
    } else {
      const targetPeriph = ctx.memo.get(parts[0]!);
      if (targetPeriph === undefined || parts.length < 2) return null;
      curPeripheral = targetPeriph;
      curBits = targetPeriph.effectiveDefaultBits;
      const secondHit = lookupInRegTree(targetPeriph.regTree, parts[1]!, ctx);
      if (secondHit === null) return null;
      if (parts.length === 2) {
        return {
          hit: secondHit,
          nextScopeItems: null,
          nextPeripheral: curPeripheral,
          enclosingDefaultBits: curBits,
        };
      }
      if (secondHit.item.kind !== "cluster") return null;
      curBits = secondHit.item.ownSizeBits ?? curBits;
      curItems = secondHit.item.children;
      startIdx = 2;
    }
  }

  if (curItems === null) return null;
  for (let idx = startIdx; idx < parts.length; idx += 1) {
    const stepHit = lookupInScopeItems(curItems, parts[idx]!, ctx);
    if (stepHit === null) return null;
    if (idx === parts.length - 1) {
      return {
        hit: stepHit,
        nextScopeItems: curItems,
        nextPeripheral: curPeripheral,
        enclosingDefaultBits: curBits,
      };
    }
    if (stepHit.item.kind !== "cluster") return null;
    curBits = stepHit.item.ownSizeBits ?? curBits;
    curItems = stepHit.item.children;
  }
  return null;
};

interface ResolvedRegFacts {
  readonly bitWidth: number | null;
  readonly dim: number | null;
  readonly dimIncrement: number | null;
}

interface ResolvedClusterFacts {
  readonly clusterBits: number | null;
  readonly children: readonly SvdRegItemTemplate[];
}

const resolveRegisterItemFacts = (
  item: Extract<SvdRegItemTemplate, { readonly kind: "register" }>,
  state: {
    readonly scopeItems: readonly SvdRegItemTemplate[] | null;
    readonly peripheral: ResolvedPeripheralLayout;
    readonly defaultBits: number | null;
  },
  ctx: SvdDerivedItemResolverContext,
): ResolvedRegFacts | null => {
  if (item.derivedFrom === null) {
    return {
      bitWidth: item.ownSizeBits ?? state.defaultBits,
      dim: item.dim,
      dimIncrement: item.dimIncrement,
    };
  }
  let resolvedBits: number | null = item.ownSizeBits;
  let resolvedDim: number | null = item.dim;
  let resolvedInc: number | null = item.dimIncrement;
  let allowInheritedDim = item.dim === null;
  let curRef: string | null = item.derivedFrom;
  let curState = {
    scopeItems: state.scopeItems,
    peripheral: state.peripheral,
    enclosingDefaultBits: state.defaultBits,
  };
  const visited = new Set<SvdRegItemTemplate>([item]);
  let hops = 0;

  while (curRef !== null) {
    hops += 1;
    if (hops > MAX_SVD_DERIVED_ITEM_DEPTH) return null;
    const hop = lookupSingleDerivedHop(curRef, curState, ctx);
    if (hop === null || hop.hit.item.kind !== "register") return null;
    const target = hop.hit.item;
    if (visited.has(target)) return null;
    visited.add(target);
    resolvedBits ??= target.ownSizeBits;
    if (hop.hit.matchedExpandedInstance) {
      allowInheritedDim = false;
    } else if (
      allowInheritedDim &&
      resolvedDim === null &&
      target.dim !== null
    ) {
      resolvedDim = target.dim;
      resolvedInc ??= target.dimIncrement;
    }
    curState = {
      scopeItems: hop.nextScopeItems,
      peripheral: hop.nextPeripheral,
      enclosingDefaultBits: hop.enclosingDefaultBits,
    };
    curRef = target.derivedFrom;
  }

  return {
    bitWidth:
      resolvedBits ?? curState.enclosingDefaultBits ?? state.defaultBits,
    dim: resolvedDim,
    dimIncrement: resolvedInc,
  };
};

const resolveClusterItemFacts = (
  item: Extract<SvdRegItemTemplate, { readonly kind: "cluster" }>,
  state: {
    readonly scopeItems: readonly SvdRegItemTemplate[] | null;
    readonly peripheral: ResolvedPeripheralLayout;
    readonly defaultBits: number | null;
  },
  ctx: SvdDerivedItemResolverContext,
): ResolvedClusterFacts | null => {
  if (item.derivedFrom === null) {
    return {
      clusterBits: item.ownSizeBits ?? state.defaultBits,
      children: item.children,
    };
  }
  const chainNewestFirst: Array<
    Extract<SvdRegItemTemplate, { readonly kind: "cluster" }>
  > = [item];
  const visited = new Set<SvdRegItemTemplate>([item]);
  let curRef: string | null = item.derivedFrom;
  let curState = {
    scopeItems: state.scopeItems,
    peripheral: state.peripheral,
    enclosingDefaultBits: state.defaultBits,
  };

  while (curRef !== null) {
    if (chainNewestFirst.length > MAX_SVD_DERIVED_ITEM_DEPTH) return null;
    const hop = lookupSingleDerivedHop(curRef, curState, ctx);
    if (hop === null || hop.hit.item.kind !== "cluster") return null;
    const target = hop.hit.item;
    if (visited.has(target)) return null;
    visited.add(target);
    chainNewestFirst.push(target);
    curState = {
      scopeItems: hop.nextScopeItems,
      peripheral: hop.nextPeripheral,
      enclosingDefaultBits: hop.enclosingDefaultBits,
    };
    curRef = target.derivedFrom;
  }

  let resolvedBits: number | null = null;
  for (const cl of chainNewestFirst) {
    resolvedBits ??= cl.ownSizeBits;
  }
  const baseCluster = chainNewestFirst[chainNewestFirst.length - 1]!;
  let mergedChildren: readonly SvdRegItemTemplate[];
  if (chainNewestFirst.length === 2 && item.children.length === 0) {
    mergedChildren = baseCluster.children;
  } else {
    const out: SvdRegItemTemplate[] = [];
    const byNameIdx = new Map<string, number>();
    for (let idx = chainNewestFirst.length - 1; idx >= 0; idx -= 1) {
      for (const ch of chainNewestFirst[idx]!.children) {
        if (ch.name !== null) {
          const prevIdx = byNameIdx.get(ch.name);
          if (prevIdx !== undefined) {
            out[prevIdx] = ch;
            continue;
          }
          byNameIdx.set(ch.name, out.length);
        }
        out.push(ch);
      }
    }
    mergedChildren = out;
  }

  return {
    clusterBits:
      resolvedBits ?? curState.enclosingDefaultBits ?? state.defaultBits,
    children: mergedChildren,
  };
};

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
    const blocks = node.hasDeclaredBlocks ? node.ownBlocks : running.blocks;
    let regTree =
      node.hasDeclaredBlocks && node.ownRegTemplates === null
        ? null
        : running.regTree;
    if (node.ownRegTemplates !== null) {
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
    }
    const next: ResolvedPeripheralLayout = {
      effectiveDefaultBits,
      blocks,
      regTree,
    };
    treeBudget.memoizedFrames +=
      BigInt(next.blocks.length) + (next.regTree?.totalFrames ?? 0n);
    if (treeBudget.memoizedFrames >= MAX_MEASURABLE_SVD_WORK) {
      return null;
    }
    memo.set(node.name, next);
    running = next;
  }
  return running;
}

const registerFactsIntervals = (facts: ResolvedRegFacts | null): bigint => {
  if (facts === null) return 0n;
  const { bitWidth, dim, dimIncrement } = facts;
  if (bitWidth === null || bitWidth === 0) return 0n;
  const singleBytes = Math.ceil(bitWidth / 8);
  if (singleBytes <= 0) return 0n;
  if (dim === null) return 1n;
  const inc = dimIncrement ?? singleBytes;
  if (inc < singleBytes) return 0n;
  return inc === singleBytes ? 1n : BigInt(dim);
};

function* measureTemplateIntervalsSteps(
  item: SvdRegItemTemplate,
  env: {
    readonly scopeItems: readonly SvdRegItemTemplate[] | null;
    readonly peripheral: ResolvedPeripheralLayout;
    readonly defaultBits: number | null;
    readonly cache: WeakMap<SvdRegItemTemplate, Map<number, bigint>>;
    readonly resolverCtx: SvdDerivedItemResolverContext;
  },
  cursor: SvdCooperativeCursor,
): Generator<"step", bigint, void> {
  if (item.kind === "register") {
    return registerFactsIntervals(
      resolveRegisterItemFacts(
        item,
        {
          scopeItems: env.scopeItems,
          peripheral: env.peripheral,
          defaultBits: env.defaultBits,
        },
        env.resolverCtx,
      ),
    );
  }
  const bitsKey = env.defaultBits ?? 0;
  if (!item.hasDerivedRef) {
    const cached = env.cache.get(item)?.get(bitsKey);
    if (cached !== undefined) return cached;
  }

  interface ClusterMeasureFrame {
    readonly cluster: Extract<SvdRegItemTemplate, { readonly kind: "cluster" }>;
    readonly scopeItems: readonly SvdRegItemTemplate[] | null;
    readonly bits: number | null;
    resolved: ResolvedClusterFacts | null;
    entered: boolean;
  }
  const stack: ClusterMeasureFrame[] = [
    {
      cluster: item,
      scopeItems: env.scopeItems,
      bits: env.defaultBits,
      resolved: null,
      entered: false,
    },
  ];
  const localSums = new Map<ClusterMeasureFrame, bigint>();
  let rootResult = 0n;

  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const top = stack[stack.length - 1]!;
    const topKey = top.bits ?? 0;
    if (
      !top.cluster.hasDerivedRef &&
      env.cache.get(top.cluster)?.has(topKey) === true
    ) {
      const val = env.cache.get(top.cluster)!.get(topKey)!;
      stack.pop();
      if (stack.length === 0) rootResult = val;
      continue;
    }
    if (!top.entered) {
      top.entered = true;
      top.resolved = resolveClusterItemFacts(
        top.cluster,
        {
          scopeItems: top.scopeItems,
          peripheral: env.peripheral,
          defaultBits: top.bits,
        },
        env.resolverCtx,
      );
      if (top.resolved === null) {
        localSums.set(top, 0n);
        stack.pop();
        if (stack.length === 0) rootResult = 0n;
        continue;
      }
      const effBits = top.resolved.clusterBits;
      const children = top.resolved.children;
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const ch = children[i]!;
        if (ch.kind === "cluster") {
          const chKey = effBits ?? 0;
          if (ch.hasDerivedRef || env.cache.get(ch)?.has(chKey) !== true) {
            stack.push({
              cluster: ch,
              scopeItems: children,
              bits: effBits,
              resolved: null,
              entered: false,
            });
          }
        }
      }
      continue;
    }
    stack.pop();
    const resolved = top.resolved!;
    const effBits = resolved.clusterBits;
    const children = resolved.children;
    let childSum = 0n;
    for (const ch of children) {
      cursor.stepsSinceYield += 1;
      if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
        cursor.stepsSinceYield = 0;
        yield "step";
      }
      if (ch.kind === "register") {
        childSum += registerFactsIntervals(
          resolveRegisterItemFacts(
            ch,
            {
              scopeItems: children,
              peripheral: env.peripheral,
              defaultBits: effBits,
            },
            env.resolverCtx,
          ),
        );
      } else if (!ch.hasDerivedRef) {
        childSum += env.cache.get(ch)!.get(effBits ?? 0)!;
      } else {
        childSum += yield* measureTemplateIntervalsSteps(
          ch,
          {
            scopeItems: children,
            peripheral: env.peripheral,
            defaultBits: effBits,
            cache: env.cache,
            resolverCtx: env.resolverCtx,
          },
          cursor,
        );
      }
    }
    const total = BigInt(top.cluster.dim) * childSum;
    if (!top.cluster.hasDerivedRef) {
      let byBits = env.cache.get(top.cluster);
      if (byBits === undefined) {
        byBits = new Map<number, bigint>();
        env.cache.set(top.cluster, byBits);
      }
      byBits.set(topKey, total);
    }
    localSums.set(top, total);
    if (stack.length === 0) rootResult = total;
  }
  if (!item.hasDerivedRef) {
    return env.cache.get(item)!.get(bitsKey)!;
  }
  return rootResult;
}

function* measureRegTreeIntervalsSteps(
  peripheral: ResolvedPeripheralLayout,
  caches: {
    readonly treeCache: WeakMap<PersistentRegNode, Map<number, bigint>>;
    readonly itemCache: WeakMap<SvdRegItemTemplate, Map<number, bigint>>;
    readonly resolverCtx: SvdDerivedItemResolverContext;
  },
  cursor: SvdCooperativeCursor,
): Generator<"step", bigint, void> {
  const root = peripheral.regTree;
  const defaultBits = peripheral.effectiveDefaultBits;
  if (root === null) return 0n;
  const bitsKey = defaultBits ?? 0;
  if (!root.hasDerivedRef) {
    const existing = caches.treeCache.get(root)?.get(bitsKey);
    if (existing !== undefined) return existing;
  }

  const stack: { readonly node: PersistentRegNode; entered: boolean }[] = [
    { node: root, entered: false },
  ];
  const nodeSums = new Map<PersistentRegNode, bigint>();
  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const top = stack[stack.length - 1]!;
    if (
      !top.node.hasDerivedRef &&
      caches.treeCache.get(top.node)?.has(bitsKey) === true
    ) {
      stack.pop();
      continue;
    }
    if (!top.entered) {
      top.entered = true;
      if (
        top.node.right !== null &&
        (top.node.right.hasDerivedRef ||
          caches.treeCache.get(top.node.right)?.has(bitsKey) !== true)
      ) {
        stack.push({ node: top.node.right, entered: false });
      }
      if (
        top.node.left !== null &&
        (top.node.left.hasDerivedRef ||
          caches.treeCache.get(top.node.left)?.has(bitsKey) !== true)
      ) {
        stack.push({ node: top.node.left, entered: false });
      }
      continue;
    }
    stack.pop();
    const ownIntervals = yield* measureTemplateIntervalsSteps(
      top.node.item,
      {
        scopeItems: null,
        peripheral,
        defaultBits,
        cache: caches.itemCache,
        resolverCtx: caches.resolverCtx,
      },
      cursor,
    );
    const leftIntervals =
      top.node.left === null
        ? 0n
        : top.node.left.hasDerivedRef
          ? (nodeSums.get(top.node.left) ?? 0n)
          : caches.treeCache.get(top.node.left)!.get(bitsKey)!;
    const rightIntervals =
      top.node.right === null
        ? 0n
        : top.node.right.hasDerivedRef
          ? (nodeSums.get(top.node.right) ?? 0n)
          : caches.treeCache.get(top.node.right)!.get(bitsKey)!;
    const sum = ownIntervals + leftIntervals + rightIntervals;
    if (!top.node.hasDerivedRef) {
      let byBits = caches.treeCache.get(top.node);
      if (byBits === undefined) {
        byBits = new Map<number, bigint>();
        caches.treeCache.set(top.node, byBits);
      }
      byBits.set(bitsKey, sum);
    } else {
      nodeSums.set(top.node, sum);
    }
  }
  return root.hasDerivedRef
    ? (nodeSums.get(root) ?? 0n)
    : caches.treeCache.get(root)!.get(bitsKey)!;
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
  readonly isRootScope: boolean;
  readonly baseOffset: number;
  readonly defaultBits: number | null;
}

function* materializeRegTemplatesSteps(
  rootTemplates: readonly SvdRegItemTemplate[],
  peripheral: ResolvedPeripheralLayout,
  resolverCtx: SvdDerivedItemResolverContext,
  cursor: SvdCooperativeCursor,
): Generator<"step", RelativeSpanDescriptor[], void> {
  if (rootTemplates.length === 0) return [];
  const descriptors: RelativeSpanDescriptor[] = [];
  const stack: TemplateExpandFrame[] = [
    {
      items: rootTemplates,
      isRootScope: true,
      baseOffset: 0,
      defaultBits: peripheral.effectiveDefaultBits,
    },
  ];

  while (stack.length > 0) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const frame = stack.pop()!;
    const scopeItems = frame.isRootScope ? null : frame.items;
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
        const facts = resolveRegisterItemFacts(
          item,
          {
            scopeItems,
            peripheral,
            defaultBits: frame.defaultBits,
          },
          resolverCtx,
        );
        if (facts === null) continue;
        const { bitWidth, dim, dimIncrement } = facts;
        if (bitWidth === null || bitWidth === 0) continue;
        const singleBytes = Math.ceil(bitWidth / 8);
        if (singleBytes <= 0) continue;
        if (dim === null) {
          descriptors.push({ offset, size: singleBytes, count: 1, stride: 0 });
          continue;
        }
        const inc = dimIncrement ?? singleBytes;
        if (inc < singleBytes) continue;
        if (inc === singleBytes) {
          descriptors.push({
            offset,
            size: Math.min(0x1_0000_0000, dim * singleBytes),
            count: 1,
            stride: 0,
          });
        } else {
          descriptors.push({
            offset,
            size: singleBytes,
            count: dim,
            stride: inc,
          });
        }
        continue;
      }

      const clusterFacts = resolveClusterItemFacts(
        item,
        {
          scopeItems,
          peripheral,
          defaultBits: frame.defaultBits,
        },
        resolverCtx,
      );
      if (clusterFacts === null) continue;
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
            items: clusterFacts.children,
            isRootScope: false,
            baseOffset: instBase,
            defaultBits: clusterFacts.clusterBits,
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
    const hasDeclaredBlocks =
      xmlChildrenNamed(periphEl, "addressBlock").length > 0;
    const ownBlocks = extractAddressBlockDescriptors(periphEl);
    let ownRegTemplates: readonly SvdRegItemTemplate[] | null = null;
    const registersEl = xmlFirstChildNamed(periphEl, "registers");
    if (registersEl !== undefined) {
      ownRegTemplates = yield* parseRegisterTemplatesSteps(registersEl, cursor);
    }

    const entry: RawSvdPeripheral = {
      name,
      baseAddress,
      derivedFrom,
      ownSizeBits,
      hasDeclaredBlocks,
      ownBlocks,
      ownRegTemplates,
    };
    rawEntries.push(entry);
    byName.set(name, entry);
  }
  return ok({ rawEntries, byName });
}

const coalescePeripheralIntervals = (
  raw: SvdAddressInterval[],
): readonly SvdAddressInterval[] => {
  if (raw.length <= 1) return raw;
  raw.sort(
    (a, b) => a.startAddress - b.startAddress || a.endAddress - b.endAddress,
  );
  const out: SvdAddressInterval[] = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const next = raw[i]!;
    const prev = out[out.length - 1]!;
    if (next.startAddress < prev.endAddress) {
      if (next.endAddress > prev.endAddress) {
        out[out.length - 1] = {
          name: prev.name,
          peripheralBase: prev.peripheralBase,
          startAddress: prev.startAddress,
          endAddress: next.endAddress,
        };
      }
    } else {
      out.push(next);
    }
  }
  return out;
};

function* expandSvdIntervalsSteps(
  rawEntries: readonly RawSvdPeripheral[],
  memo: ReadonlyMap<string, ResolvedPeripheralLayout>,
  resolverCtx: SvdDerivedItemResolverContext,
  cursor: SvdCooperativeCursor,
): Generator<"step", SvdAddressInterval[], void> {
  const intervals: SvdAddressInterval[] = [];

  for (const entry of rawEntries) {
    const resolved = memo.get(entry.name);
    if (resolved === undefined) continue;
    let regDescriptors: readonly RelativeSpanDescriptor[] = [];
    if (resolved.regTree !== null) {
      const mergedTemplates = yield* collectRegTreeTemplatesSteps(
        resolved.regTree,
        cursor,
      );
      regDescriptors = yield* materializeRegTemplatesSteps(
        mergedTemplates,
        resolved,
        resolverCtx,
        cursor,
      );
    }
    const periphIntervals: SvdAddressInterval[] = [];
    for (const source of [resolved.blocks, regDescriptors]) {
      for (const desc of source) {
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
          periphIntervals.push({
            name: entry.name,
            peripheralBase: entry.baseAddress,
            startAddress,
            endAddress,
          });
        }
      }
    }
    for (const iv of coalescePeripheralIntervals(periphIntervals)) {
      intervals.push(iv);
    }
  }
  return intervals;
}

function* measurePeripheralWorkSteps(
  rawEntries: readonly RawSvdPeripheral[],
  byName: ReadonlyMap<string, RawSvdPeripheral>,
  state: {
    readonly deviceDefaultBits: number | null;
    readonly memo: Map<string, ResolvedPeripheralLayout>;
    readonly unnamedCounter: { nextId: number };
    readonly treeBudget: SvdTreeBudget;
    readonly resolverCtx: SvdDerivedItemResolverContext;
  },
  cursor: SvdCooperativeCursor,
): Generator<
  "step",
  { readonly totalRequired: bigint; readonly cappedAtCeiling: boolean },
  void
> {
  for (let i = 0; i < rawEntries.length; i += 1) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const resolved = yield* resolvePeripheralLayoutSteps(
      rawEntries[i]!.name,
      byName,
      state.deviceDefaultBits,
      state.memo,
      state.unnamedCounter,
      state.treeBudget,
      cursor,
    );
    if (resolved === null) {
      const lowerBound =
        state.treeBudget.memoizedFrames > state.treeBudget.maxNodes
          ? state.treeBudget.memoizedFrames
          : state.treeBudget.maxNodes + 1n;
      return {
        totalRequired: lowerBound,
        cappedAtCeiling: true,
      };
    }
  }

  const caches = {
    treeCache: new WeakMap<PersistentRegNode, Map<number, bigint>>(),
    itemCache: new WeakMap<SvdRegItemTemplate, Map<number, bigint>>(),
    resolverCtx: state.resolverCtx,
  };
  let totalFrames = 0n;
  let totalIntervals = 0n;

  for (let i = 0; i < rawEntries.length; i += 1) {
    cursor.stepsSinceYield += 1;
    if (cursor.stepsSinceYield >= SVD_COOPERATIVE_STEP) {
      cursor.stepsSinceYield = 0;
      yield "step";
    }
    const resolved = state.memo.get(rawEntries[i]!.name);
    if (resolved === undefined) continue;
    totalIntervals += BigInt(resolved.blocks.length);
    if (resolved.regTree !== null) {
      totalFrames += resolved.regTree.totalFrames;
      totalIntervals += yield* measureRegTreeIntervalsSteps(
        resolved,
        caches,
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
  maxSvdNodes: number = DEFAULT_SVD_XML_NODES,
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
          { name: "max_svd_xml_nodes", maximum: failure.maximum },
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

  const resolverCtx: SvdDerivedItemResolverContext = {
    memo,
    scopeIndexCache: new WeakMap(),
    treeDimIndexCache: new WeakMap(),
  };

  const { totalRequired, cappedAtCeiling } = yield* measurePeripheralWorkSteps(
    rawEntries,
    byName,
    {
      deviceDefaultBits,
      memo,
      unnamedCounter,
      treeBudget,
      resolverCtx,
    },
    cursor,
  );
  if (totalRequired > BigInt(maxSvdNodes)) {
    return err(
      decodeLimit(
        "cmsis-svd",
        `svd_xml peripheral inheritance and register clusters expand to ${cappedAtCeiling ? "at least " : ""}${String(totalRequired)} items, exceeding max_svd_xml_nodes (${String(maxSvdNodes)}).`,
        {
          name: "max_svd_xml_nodes",
          maximum: maxSvdNodes,
          ...(cappedAtCeiling ? {} : { required: Number(totalRequired) }),
        },
      ),
    );
  }

  const intervals = yield* expandSvdIntervalsSteps(
    rawEntries,
    memo,
    resolverCtx,
    cursor,
  );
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
  maxSvdNodes: number = DEFAULT_SVD_XML_NODES,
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

/** A unique CMSIS-SVD peripheral at an address, or coverage by competing equal-width peripherals. */
export type LiteralPoolSvdMatch =
  | { readonly name: string; readonly baseAddress: number }
  | "ambiguous";

export const findSvdMatch = (
  value: number,
  svdProfile: SvdPeripheralProfile,
): LiteralPoolSvdMatch | undefined => {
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
      return seg.match ?? "ambiguous";
    }
  }
  return undefined;
};

const nonMmioClassification = (
  regionKind: FirmwareMmioRegionKind,
): ConstantClassification => ({
  regionKind,
  svdAmbiguous: false,
  architecturalBlock: null,
  svdPeripheral: null,
  svdRegisterOffset: null,
  mmioBaseAddress: null,
});

const classifyExplicitSvdMatch = (
  u32: number,
  isa: FirmwareLiteralPoolArchitecture,
  svdMatch: { readonly name: string; readonly baseAddress: number },
): ConstantClassification => {
  const svdRegisterOffset = formatHexAddress(u32 - svdMatch.baseAddress);
  if (isa === "arm-thumb" && u32 >= 0xe000_0000 && u32 <= 0xe00f_ffff) {
    return {
      regionKind: "cortex_m_ppb_scs",
      svdAmbiguous: false,
      architecturalBlock: classifyCortexMPpbBlock(u32),
      svdPeripheral: svdMatch.name,
      svdRegisterOffset,
      mmioBaseAddress: svdMatch.baseAddress,
    };
  }
  const regionKind: FirmwareMmioRegionKind =
    isa === "arm-thumb"
      ? "cortex_m_peripheral"
      : isa === "xtensa"
        ? "esp_peripheral"
        : "svd_peripheral";
  return {
    regionKind,
    svdAmbiguous: false,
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
      svdAmbiguous: false,
      architecturalBlock: classifyCortexMPpbBlock(u32),
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: fallbackPage,
    };
  }
  if (u32 >= 0x4000_0000 && u32 <= 0x5fff_ffff) {
    return {
      regionKind: "cortex_m_peripheral",
      svdAmbiguous: false,
      architecturalBlock: null,
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: fallbackPage,
    };
  }
  if (u32 >= 0x2000_0000 && u32 <= 0x3fff_ffff) {
    return nonMmioClassification("cortex_m_sram");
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
      svdAmbiguous: false,
      architecturalBlock: null,
      svdPeripheral: null,
      svdRegisterOffset: null,
      mmioBaseAddress: (u32 & 0xffff_f000) >>> 0,
    };
  }
  if (u32 >= 0x3ff8_0000 && u32 <= 0x3fff_ffff) {
    return nonMmioClassification("esp_sram_rtc");
  }
  return null;
};

const isWithinMappedImage = (
  value: number,
  isa: FirmwareLiteralPoolArchitecture,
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
  readonly isa: FirmwareLiteralPoolArchitecture;
  readonly baseAddress: number;
  readonly fileBytes: number;
  readonly svdProfile: SvdPeripheralProfile;
}): ConstantClassification => {
  const u32 = options.value >>> 0;
  const svdMatch = findSvdMatch(u32, options.svdProfile);
  if (svdMatch === "ambiguous") {
    // The SVD establishes peripheral space even when it cannot name one owner.
    const ppb =
      options.isa === "arm-thumb"
        ? classifyThumbArchitecturalFallback(u32)
        : null;
    return ppb?.regionKind === "cortex_m_ppb_scs"
      ? { ...ppb, svdAmbiguous: true }
      : {
          regionKind: "svd_peripheral",
          svdAmbiguous: true,
          architecturalBlock: null,
          svdPeripheral: null,
          svdRegisterOffset: null,
          mmioBaseAddress: (u32 & 0xffff_f000) >>> 0,
        };
  }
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
    return nonMmioClassification("mapped_image");
  }
  if (options.isa === "arm-thumb") {
    const thumbMatch = classifyThumbArchitecturalFallback(u32);
    if (thumbMatch !== null) return thumbMatch;
  } else if (options.isa === "xtensa") {
    const xtensaMatch = classifyXtensaArchitecturalFallback(u32);
    if (xtensaMatch !== null) return xtensaMatch;
  }
  return nonMmioClassification("other");
};

/** Create a bounded per-scan memoizing constant classifier. */
export const createConstantClassifier = (context: {
  readonly isa: FirmwareLiteralPoolArchitecture;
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
