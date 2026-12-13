import type { Element, Node } from "@xmldom/xmldom";
import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  isXmlElement,
  xmlFirstChildNamed,
  xmlFirstChildTrimmedText,
  xmlTrimmedAttribute,
} from "../xmlDocument.js";
import { stripSvdLeadingZeros } from "./firmwareMmio.js";

export type SvdTreeParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

export type SvdRegisterAccess =
  | "read-only"
  | "write-only"
  | "read-write"
  | "writeOnce"
  | "read-writeOnce";

export interface SvdExpandedRegister {
  readonly offset: bigint;
  readonly name: string;
  readonly description: string | null;
  readonly sizeBits: number | null;
  readonly access?: SvdRegisterAccess | null;
  readonly sourcePeripheral: string;
}

export type SvdCharCharger = (chars: number) => SvdTreeParseError | null;
export type SvdStepCharger = (
  steps: number,
  fallbackCharWeight?: number,
) => SvdTreeParseError | null;

export interface SvdTreeBudgets {
  readonly chargeChars: SvdCharCharger;
  readonly chargeSteps: SvdStepCharger;
  readonly chargeRegisters: SvdCharCharger;
}

const HEX_UINT = /^0x([0-9a-fA-F]+)$/u;
const BIN_UINT = /^(?:0b|#)([01]+)$/u;
const DEC_UINT = /^([0-9]+)$/u;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_HEX_SIGNIFICANT_DIGITS = 17;
const MAX_BIN_SIGNIFICANT_DIGITS = 65;
const MAX_DEC_SIGNIFICANT_DIGITS = 20;
const MAX_SKIPPED_DIAGNOSTICS = 32;
// not-an-allowance: CMSIS-SVD single-element dim ceiling before expanding per-item work against max_svd_expanded_chars
const SVD_DIM_ELEMENT_CAP = 1024;
export const CHAR_COST_PER_WORK_ITEM = 16;

/** Parse a CMSIS-SVD non-negative integer bounded before BigInt allocation. */
export const parseSvdBigUint = (
  text: string | null,
  maxAllowed: bigint = MAX_UINT64,
): bigint | null => {
  if (text === null) return null;
  const trimmed = text.trim();
  const hexMatch = HEX_UINT.exec(trimmed);
  if (hexMatch !== null) {
    const sig = stripSvdLeadingZeros(hexMatch[1]!);
    if (sig.length > MAX_HEX_SIGNIFICANT_DIGITS) return null;
    const value = BigInt(`0x${sig}`);
    return value <= maxAllowed ? value : null;
  }
  const binMatch = BIN_UINT.exec(trimmed);
  if (binMatch !== null) {
    const sig = stripSvdLeadingZeros(binMatch[1]!);
    if (sig.length > MAX_BIN_SIGNIFICANT_DIGITS) return null;
    const value = BigInt(`0b${sig}`);
    return value <= maxAllowed ? value : null;
  }
  const decMatch = DEC_UINT.exec(trimmed);
  if (decMatch !== null) {
    const sig = stripSvdLeadingZeros(decMatch[1]!);
    if (sig.length > MAX_DEC_SIGNIFICANT_DIGITS) return null;
    const value = BigInt(sig);
    return value <= maxAllowed ? value : null;
  }
  return null;
};

export const parseSvdBitWidth = (text: string | null): number | null => {
  const bits = parseSvdBigUint(text, 1024n);
  return bits !== null && bits > 0n ? Number(bits) : null;
};

export const parseSvdAccess = (
  text: string | null,
): SvdRegisterAccess | null => {
  if (text === null) return null;
  const trimmed = text.trim();
  if (
    trimmed === "read-only" ||
    trimmed === "write-only" ||
    trimmed === "read-write" ||
    trimmed === "writeOnce" ||
    trimmed === "read-writeOnce"
  ) {
    return trimmed;
  }
  return null;
};

export const expandSvdDimIndices = (
  dim: number,
  dimIndexRaw: string | null,
): string[] => {
  if (dimIndexRaw !== null && dimIndexRaw.length > 0) {
    if (dimIndexRaw.includes(",")) {
      const rawParts = dimIndexRaw.split(",", dim + 1);
      if (rawParts.length === dim) return rawParts.map((part) => part.trim());
    }
    const trimmed = dimIndexRaw.trim();
    const rangeMatch = /^(\d+)-(\d+)$/u.exec(trimmed);
    if (rangeMatch?.[1] && rangeMatch[2]) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (end >= start && end - start + 1 === dim) {
        return Array.from({ length: dim }, (_, idx) => String(start + idx));
      }
    }
    const alphaRangeMatch = /^([A-Za-z])-([A-Za-z])$/u.exec(trimmed);
    if (alphaRangeMatch?.[1] && alphaRangeMatch[2]) {
      const startCode = alphaRangeMatch[1].codePointAt(0)!;
      const endCode = alphaRangeMatch[2].codePointAt(0)!;
      if (endCode >= startCode && endCode - startCode + 1 === dim) {
        return Array.from({ length: dim }, (_, idx) =>
          String.fromCodePoint(startCode + idx),
        );
      }
    }
  }
  return Array.from({ length: dim }, (_, idx) => String(idx));
};

export const countSvdDimPlaceholders = (template: string): number => {
  let count = 0;
  let cursor = 0;
  while (true) {
    const found = template.indexOf("%s", cursor);
    if (found < 0) return count;
    count += 1;
    cursor = found + 2;
  }
};

export const projectedSvdDimNameLength = (
  template: string,
  placeholderCount: number,
  indexToken: string,
): number =>
  placeholderCount > 0
    ? template.length + placeholderCount * (indexToken.length - 2)
    : template.length + indexToken.length;

export const formatSvdDimName = (
  template: string,
  indexToken: string,
): string =>
  template.includes("%s")
    ? template.replaceAll("%s", () => indexToken)
    : `${template}${indexToken}`;

export interface ParsedSvdDimSpec {
  readonly dim: number;
  readonly dimIncrement: bigint;
  readonly sourceElement: Element;
}

export type SvdDimParseOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly spec: ParsedSvdDimSpec };

export const parseSvdDimSpec = (element: Element): SvdDimParseOutcome => {
  const dimRaw = xmlFirstChildTrimmedText(element, "dim");
  if (dimRaw === null) return { kind: "none" };
  const dimVal = parseSvdBigUint(dimRaw);
  const dimInc = parseSvdBigUint(
    xmlFirstChildTrimmedText(element, "dimIncrement"),
  );
  if (
    dimVal === null ||
    dimVal <= 0n ||
    dimVal > BigInt(SVD_DIM_ELEMENT_CAP) ||
    dimInc === null
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "valid",
    spec: {
      dim: Number(dimVal),
      dimIncrement: dimInc,
      sourceElement: element,
    },
  };
};

interface IndexedElementHit {
  readonly element: Element;
  readonly order: number;
}

interface SvdDimCandidate {
  readonly element: Element;
  readonly order: number;
  readonly rawName: string;
  readonly count: number;
}

interface SvdDerivedDimCandidate {
  readonly element: Element;
  readonly order: number;
  readonly rawName: string;
  readonly derivedFrom: string;
}

interface ResolvedInheritedDim {
  readonly count: number;
  readonly tokenSource: Element;
}

interface SvdElementNameIndex {
  readonly exactByName: ReadonlyMap<string, IndexedElementHit>;
  readonly dimCandidates: readonly SvdDimCandidate[];
  readonly derivedDimCandidates: readonly SvdDerivedDimCandidate[];
  readonly minDimOrder: number;
  dimByName: Map<string, IndexedElementHit> | null;
  dimResolvedWithDerived: boolean;
  buildingDim: boolean;
  partialDimByName: Map<string, IndexedElementHit> | null;
}

export interface SvdTreeItemIdentity {
  readonly rawName: string | null;
  readonly offset: bigint | null;
}

export interface SvdTreeCaches {
  readonly descCache: WeakMap<Element, string | null>;
  readonly dimTokenCache: WeakMap<Element, readonly string[]>;
  readonly prunedChildrenCache: WeakMap<Element, readonly Element[]>;
  readonly registersRootCache: WeakMap<Element, Element | null>;
  readonly peripheralNameCache: WeakMap<Element, string | null>;
  readonly peripheralRegistersCache: WeakMap<Element, Element | null>;
  readonly peripheralMergedChildrenCache: WeakMap<Element, readonly Element[]>;
  readonly elementIndexCache: WeakMap<readonly Element[], SvdElementNameIndex>;
  readonly itemIdentityCache: WeakMap<Element, SvdTreeItemIdentity>;
  readonly dimSpecCache: WeakMap<Element, SvdDimParseOutcome>;
  readonly bitWidthCache: WeakMap<Element, number | null>;
  readonly accessCache: WeakMap<Element, SvdRegisterAccess | null>;
  readonly hasOwnDimIndexCache: WeakMap<Element, boolean>;
  readonly derivedFromCache: WeakMap<Element, string | null>;
  readonly resolvedDimCache: WeakMap<Element, ResolvedInheritedDim | null>;
  readonly resolvingDimElements: Set<Element>;
}

export const createSvdTreeCaches = (): SvdTreeCaches => ({
  descCache: new WeakMap(),
  dimTokenCache: new WeakMap(),
  prunedChildrenCache: new WeakMap(),
  registersRootCache: new WeakMap(),
  peripheralNameCache: new WeakMap(),
  peripheralRegistersCache: new WeakMap(),
  peripheralMergedChildrenCache: new WeakMap(),
  elementIndexCache: new WeakMap(),
  itemIdentityCache: new WeakMap(),
  dimSpecCache: new WeakMap(),
  bitWidthCache: new WeakMap(),
  accessCache: new WeakMap(),
  hasOwnDimIndexCache: new WeakMap(),
  derivedFromCache: new WeakMap(),
  resolvedDimCache: new WeakMap(),
  resolvingDimElements: new Set(),
});

/** Read and cache the trimmed `derivedFrom` attribute once per XML element. */
export const readCachedSvdDerivedFrom = (
  element: Element,
  caches: SvdTreeCaches,
): string | null => {
  if (caches.derivedFromCache.has(element)) {
    return caches.derivedFromCache.get(element) ?? null;
  }
  const value = xmlTrimmedAttribute(element, "derivedFrom");
  caches.derivedFromCache.set(element, value);
  return value;
};

/** Read and cache `<name>` and `<addressOffset>` once per `<register>`/`<cluster>` element. */
export const readCachedSvdItemIdentity = (
  element: Element,
  caches: SvdTreeCaches,
): SvdTreeItemIdentity => {
  const cached = caches.itemIdentityCache.get(element);
  if (cached !== undefined) return cached;
  const identity: SvdTreeItemIdentity = {
    rawName: xmlFirstChildTrimmedText(element, "name"),
    offset: parseSvdBigUint(xmlFirstChildTrimmedText(element, "addressOffset")),
  };
  caches.itemIdentityCache.set(element, identity);
  return identity;
};

/** Parse and cache `<dim>`/`<dimIncrement>` once per element across cluster expansions. */
export const readCachedSvdDimSpec = (
  element: Element,
  caches: SvdTreeCaches,
): SvdDimParseOutcome => {
  const cached = caches.dimSpecCache.get(element);
  if (cached !== undefined) return cached;
  const outcome = parseSvdDimSpec(element);
  caches.dimSpecCache.set(element, outcome);
  return outcome;
};

/** Parse and cache `<size>` once per element across cluster expansions. */
export const readCachedSvdBitWidth = (
  element: Element,
  caches: SvdTreeCaches,
): number | null => {
  if (caches.bitWidthCache.has(element)) {
    return caches.bitWidthCache.get(element) ?? null;
  }
  const bits = parseSvdBitWidth(xmlFirstChildTrimmedText(element, "size"));
  caches.bitWidthCache.set(element, bits);
  return bits;
};

/** Parse and cache `<access>` once per element across cluster expansions. */
export const readCachedSvdAccess = (
  element: Element,
  caches: SvdTreeCaches,
): SvdRegisterAccess | null => {
  if (caches.accessCache.has(element)) {
    return caches.accessCache.get(element) ?? null;
  }
  const access = parseSvdAccess(xmlFirstChildTrimmedText(element, "access"));
  caches.accessCache.set(element, access);
  return access;
};

/** Check and cache whether an element directly declares `<dimIndex>`. */
export const hasCachedSvdOwnDimIndex = (
  element: Element,
  caches: SvdTreeCaches,
): boolean => {
  const cached = caches.hasOwnDimIndexCache.get(element);
  if (cached !== undefined) return cached;
  const hasOwn = xmlFirstChildTrimmedText(element, "dimIndex") !== null;
  caches.hasOwnDimIndexCache.set(element, hasOwn);
  return hasOwn;
};

export const resolveSvdDimTokens = (
  element: Element,
  dim: number,
  chargeChars: SvdCharCharger,
  cache: WeakMap<Element, readonly string[]>,
): Result<readonly string[], SvdTreeParseError> => {
  const cached = cache.get(element);
  if (cached !== undefined) return ok(cached);
  const dimIndexRaw = xmlFirstChildTrimmedText(element, "dimIndex");
  if (dimIndexRaw !== null && dimIndexRaw.length > 0) {
    const limitErr = chargeChars(dimIndexRaw.length);
    if (limitErr !== null) return err(limitErr);
  }
  const tokens = expandSvdDimIndices(dim, dimIndexRaw);
  cache.set(element, tokens);
  return ok(tokens);
};

export const normalizedSvdDescription = (
  element: Element,
  cache: WeakMap<Element, string | null>,
): string | null => {
  if (cache.has(element)) return cache.get(element) ?? null;
  const raw = xmlFirstChildTrimmedText(element, "description");
  const normalized = raw === null ? null : raw.replace(/\s+/gu, " ");
  cache.set(element, normalized);
  return normalized;
};

/**
 * Normalize and prune `<register>` and `<cluster>` children once per container,
 * charging work for every raw child visited before discarding malformed entries.
 */
export const getPrunedSvdTreeChildren = (
  container: Element,
  caches: SvdTreeCaches,
  chargeSteps: SvdStepCharger,
  skipped?: string[],
): Result<readonly Element[], SvdTreeParseError> => {
  const cached = caches.prunedChildrenCache.get(container);
  if (cached !== undefined) return ok(cached);
  const pruned: Element[] = [];
  let discarded = 0;
  for (
    let child: Node | null = container.firstChild;
    child !== null;
    child = child.nextSibling
  ) {
    if (!isXmlElement(child)) continue;
    const tag = child.localName;
    if (tag !== "register" && tag !== "cluster") continue;
    const { rawName, offset } = readCachedSvdItemIdentity(child, caches);
    if (rawName === null || offset === null) {
      discarded += 1;
      if (skipped !== undefined && skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped <${tag}> (${rawName ?? "unnamed"}) without a valid <addressOffset>.`,
        );
      }
      continue;
    }
    pruned.push(child);
  }
  if (discarded > 0) {
    const limitErr = chargeSteps(discarded);
    if (limitErr !== null) return err(limitErr);
  }
  caches.prunedChildrenCache.set(container, pruned);
  return ok(pruned);
};

/**
 * Merge parent and child `<register>`/`<cluster>` declarations by original
 * declaration identity (`tag:rawName`) before flattening, preserving unmodified
 * parent entries while letting child overrides replace matching entries.
 */
export const mergeSvdTreeChildren = (
  parentChildren: readonly Element[],
  childChildren: readonly Element[],
  chargeSteps: SvdStepCharger,
  caches?: SvdTreeCaches,
): Result<readonly Element[], SvdTreeParseError> => {
  if (childChildren.length === 0) return ok(parentChildren);
  if (parentChildren.length === 0) return ok(childChildren);
  const limitErr = chargeSteps(parentChildren.length + childChildren.length);
  if (limitErr !== null) return err(limitErr);
  const merged: Element[] = [];
  const indexByKey = new Map<string, number>();
  for (const list of [parentChildren, childChildren]) {
    for (const el of list) {
      const rawName =
        caches !== undefined
          ? readCachedSvdItemIdentity(el, caches).rawName
          : xmlFirstChildTrimmedText(el, "name");
      if (rawName === null) continue;
      const key = `${el.localName}:${rawName}`;
      const existingIdx = indexByKey.get(key);
      if (existingIdx !== undefined) {
        merged[existingIdx] = el;
      } else {
        indexByKey.set(key, merged.length);
        merged.push(el);
      }
    }
  }
  return ok(merged);
};

export const getPeripheralRegistersEl = (
  periphEl: Element,
  caches: SvdTreeCaches,
): Element | undefined => {
  if (caches.peripheralRegistersCache.has(periphEl)) {
    return caches.peripheralRegistersCache.get(periphEl) ?? undefined;
  }
  const regsEl = xmlFirstChildNamed(periphEl, "registers") ?? null;
  caches.peripheralRegistersCache.set(periphEl, regsEl);
  return regsEl ?? undefined;
};

export const getOwningRegistersRoot = (
  element: Element,
  caches: SvdTreeCaches,
): Element | null => {
  if (caches.registersRootCache.has(element)) {
    return caches.registersRootCache.get(element) ?? null;
  }
  let found: Element | null = null;
  let cursor: Node | null = element.parentNode;
  while (cursor !== null && isXmlElement(cursor)) {
    if (cursor.localName === "registers") {
      found = cursor;
      break;
    }
    if (caches.registersRootCache.has(cursor)) {
      found = caches.registersRootCache.get(cursor) ?? null;
      break;
    }
    cursor = cursor.parentNode;
  }
  caches.registersRootCache.set(element, found);
  return found;
};

export const getOwningPeripheralName = (
  element: Element,
  caches: SvdTreeCaches,
): string | null => {
  if (caches.peripheralNameCache.has(element)) {
    return caches.peripheralNameCache.get(element) ?? null;
  }
  let found: string | null = null;
  let cursor: Node | null = element.parentNode;
  while (cursor !== null && isXmlElement(cursor)) {
    if (cursor.localName === "peripheral") {
      found = xmlFirstChildTrimmedText(cursor, "name");
      break;
    }
    if (caches.peripheralNameCache.has(cursor)) {
      found = caches.peripheralNameCache.get(cursor) ?? null;
      break;
    }
    cursor = cursor.parentNode;
  }
  caches.peripheralNameCache.set(element, found);
  return found;
};

const getOrBuildElementIndex = (
  elements: readonly Element[],
  caches: SvdTreeCaches,
): SvdElementNameIndex => {
  const cached = caches.elementIndexCache.get(elements);
  if (cached !== undefined) return cached;
  const exactByName = new Map<string, IndexedElementHit>();
  const dimCandidates: SvdDimCandidate[] = [];
  const derivedDimCandidates: SvdDerivedDimCandidate[] = [];
  for (let order = 0; order < elements.length; order += 1) {
    const element = elements[order]!;
    const rawName = readCachedSvdItemIdentity(element, caches).rawName;
    if (rawName === null) continue;
    if (!exactByName.has(rawName)) {
      exactByName.set(rawName, { element, order });
    }
    const dimOutcome = readCachedSvdDimSpec(element, caches);
    if (dimOutcome.kind === "valid") {
      dimCandidates.push({
        element,
        order,
        rawName,
        count: dimOutcome.spec.dim,
      });
      continue;
    }
    if (dimOutcome.kind === "none") {
      const derivedFrom = readCachedSvdDerivedFrom(element, caches);
      if (derivedFrom !== null) {
        derivedDimCandidates.push({
          element,
          order,
          rawName,
          derivedFrom,
        });
      }
    }
  }
  const minDirect = dimCandidates[0]?.order ?? Number.POSITIVE_INFINITY;
  const minDerived = derivedDimCandidates[0]?.order ?? Number.POSITIVE_INFINITY;
  const noCandidates =
    dimCandidates.length === 0 && derivedDimCandidates.length === 0;
  const built: SvdElementNameIndex = {
    exactByName,
    dimCandidates,
    derivedDimCandidates,
    minDimOrder: Math.min(minDirect, minDerived),
    dimByName: noCandidates ? new Map() : null,
    dimResolvedWithDerived: noCandidates,
    buildingDim: false,
    partialDimByName: null,
  };
  caches.elementIndexCache.set(elements, built);
  return built;
};

export type SvdDerivedTargetResolver = (
  element: Element,
  derivedRef: string,
) => Result<SvdLookupHit | null, SvdTreeParseError>;

const insertExpandedDimCandidate = (
  target: Map<string, IndexedElementHit>,
  spec: {
    readonly element: Element;
    readonly order: number;
    readonly rawName: string;
    readonly count: number;
    readonly tokenSource: Element;
  },
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
): Result<null, SvdTreeParseError> => {
  const stepErr = budgets.chargeSteps(spec.count, CHAR_COST_PER_WORK_ITEM);
  if (stepErr !== null) return err(stepErr);
  const tokensRes = resolveSvdDimTokens(
    spec.tokenSource,
    spec.count,
    budgets.chargeChars,
    caches.dimTokenCache,
  );
  if (!tokensRes.ok) return tokensRes;
  const tokens = tokensRes.value;
  const placeholderCount = countSvdDimPlaceholders(spec.rawName);
  for (let idx = 0; idx < spec.count; idx += 1) {
    const token = tokens[idx] ?? String(idx);
    const lenErr = budgets.chargeChars(
      projectedSvdDimNameLength(spec.rawName, placeholderCount, token),
    );
    if (lenErr !== null) return err(lenErr);
    const expandedName = formatSvdDimName(spec.rawName, token);
    const existing = target.get(expandedName);
    if (existing === undefined || spec.order < existing.order) {
      target.set(expandedName, {
        element: spec.element,
        order: spec.order,
      });
    }
  }
  return ok(null);
};

const resolveInheritedElementDim = (
  startElement: Element,
  firstDerivedRef: string,
  resolveDerived: SvdDerivedTargetResolver,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
): Result<ResolvedInheritedDim | null, SvdTreeParseError> => {
  if (caches.resolvedDimCache.has(startElement)) {
    return ok(caches.resolvedDimCache.get(startElement) ?? null);
  }
  if (caches.resolvingDimElements.has(startElement)) return ok(null);
  caches.resolvingDimElements.add(startElement);
  const visited = new Set<Element>([startElement]);
  const chain: Element[] = [startElement];
  let ref: string | null = firstDerivedRef;
  let found: ResolvedInheritedDim | null = null;
  try {
    while (ref !== null) {
      const hopErr = budgets.chargeSteps(1);
      if (hopErr !== null) return err(hopErr);
      const current = chain[chain.length - 1]!;
      const hitRes = resolveDerived(current, ref);
      if (!hitRes.ok) return hitRes;
      const hit = hitRes.value;
      if (hit === null || hit.matchedAsInstance) break;
      const targetEl = hit.element;
      if (targetEl.localName !== startElement.localName) break;
      if (visited.has(targetEl) || caches.resolvingDimElements.has(targetEl)) {
        break;
      }
      const ownDim = readCachedSvdDimSpec(targetEl, caches);
      if (ownDim.kind === "valid") {
        let tokenSource = ownDim.spec.sourceElement;
        for (const node of chain) {
          if (hasCachedSvdOwnDimIndex(node, caches)) {
            tokenSource = node;
            break;
          }
        }
        found = { count: ownDim.spec.dim, tokenSource };
        break;
      }
      if (ownDim.kind === "invalid") break;
      const cachedTarget = caches.resolvedDimCache.get(targetEl);
      if (cachedTarget !== undefined) {
        if (cachedTarget !== null) {
          let tokenSource = cachedTarget.tokenSource;
          for (const node of chain) {
            if (hasCachedSvdOwnDimIndex(node, caches)) {
              tokenSource = node;
              break;
            }
          }
          found = { count: cachedTarget.count, tokenSource };
        }
        break;
      }
      visited.add(targetEl);
      chain.push(targetEl);
      ref = readCachedSvdDerivedFrom(targetEl, caches);
    }
  } finally {
    caches.resolvingDimElements.delete(startElement);
  }
  caches.resolvedDimCache.set(startElement, found);
  return ok(found);
};

const populateDimLookup = (
  index: SvdElementNameIndex,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
  resolveDerived?: SvdDerivedTargetResolver,
): Result<ReadonlyMap<string, IndexedElementHit>, SvdTreeParseError> => {
  if (
    index.dimByName !== null &&
    (index.dimResolvedWithDerived ||
      resolveDerived === undefined ||
      index.derivedDimCandidates.length === 0)
  ) {
    return ok(index.dimByName);
  }
  const builtDim = new Map<string, IndexedElementHit>();
  index.buildingDim = true;
  index.partialDimByName = builtDim;
  try {
    for (const candidate of index.dimCandidates) {
      const ins = insertExpandedDimCandidate(
        builtDim,
        {
          element: candidate.element,
          order: candidate.order,
          rawName: candidate.rawName,
          count: candidate.count,
          tokenSource: candidate.element,
        },
        budgets,
        caches,
      );
      if (!ins.ok) return ins;
    }
    if (resolveDerived !== undefined) {
      for (const derived of index.derivedDimCandidates) {
        const inhRes = resolveInheritedElementDim(
          derived.element,
          derived.derivedFrom,
          resolveDerived,
          budgets,
          caches,
        );
        if (!inhRes.ok) return inhRes;
        if (inhRes.value === null) continue;
        const ins = insertExpandedDimCandidate(
          builtDim,
          {
            element: derived.element,
            order: derived.order,
            rawName: derived.rawName,
            count: inhRes.value.count,
            tokenSource: inhRes.value.tokenSource,
          },
          budgets,
          caches,
        );
        if (!ins.ok) return ins;
      }
    }
  } finally {
    index.buildingDim = false;
    index.partialDimByName = null;
  }
  index.dimByName = builtDim;
  index.dimResolvedWithDerived =
    resolveDerived !== undefined || index.derivedDimCandidates.length === 0;
  return ok(builtDim);
};

export interface SvdLookupHit {
  readonly element: Element;
  readonly matchedAsInstance: boolean;
}

export const findIndexedSvdElementByName = (
  elements: readonly Element[],
  targetName: string,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
  resolveDerived?: SvdDerivedTargetResolver,
): Result<SvdLookupHit | undefined, SvdTreeParseError> => {
  const index = getOrBuildElementIndex(elements, caches);
  const exact = index.exactByName.get(targetName);
  if (exact !== undefined && exact.order < index.minDimOrder) {
    return ok({ element: exact.element, matchedAsInstance: false });
  }
  if (index.buildingDim) {
    if (exact !== undefined) {
      return ok({ element: exact.element, matchedAsInstance: false });
    }
    const partialHit = index.partialDimByName?.get(targetName);
    return ok(
      partialHit === undefined
        ? undefined
        : { element: partialHit.element, matchedAsInstance: true },
    );
  }
  const dimMapRes = populateDimLookup(index, budgets, caches, resolveDerived);
  if (!dimMapRes.ok) return dimMapRes;
  const dimHit = dimMapRes.value.get(targetName);
  if (
    exact !== undefined &&
    (dimHit === undefined || exact.order <= dimHit.order)
  ) {
    return ok({ element: exact.element, matchedAsInstance: false });
  }
  return ok(
    dimHit === undefined
      ? undefined
      : { element: dimHit.element, matchedAsInstance: true },
  );
};
