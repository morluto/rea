import type { Element, Node } from "@xmldom/xmldom";
import { malformedInput, type ParseFailureError } from "../parseFailure.js";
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
// not-an-allowance: structural recursion depth guard for nested CMSIS-SVD <cluster> and derivedFrom chains
export const SVD_DERIVED_DEPTH_LIMIT = 64;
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
  resolved: boolean;
}

interface ResolvedInheritedDim {
  readonly count: number;
  readonly tokenSource: Element;
}

interface SuffixBucketGroup {
  readonly bySuffix: Map<string, SvdDerivedDimCandidate[]>;
  readonly suffixLengths: readonly number[];
}

interface SvdElementNameIndex {
  readonly exactByName: ReadonlyMap<string, IndexedElementHit>;
  readonly dimCandidates: readonly SvdDimCandidate[];
  readonly minDirectDimOrder: number;
  readonly minDimOrder: number;
  directDimByName: Map<string, IndexedElementHit> | null;
  readonly derivedDimByName: Map<string, IndexedElementHit>;
  readonly resolvedLookupCache: Map<string, SvdLookupHit | undefined>;
  readonly pendingPlainDerivedByRawName: Map<string, SvdDerivedDimCandidate[]>;
  readonly plainDerivedLengths: readonly number[];
  readonly pendingPlaceholderByPrefixOnly: Map<
    string,
    SvdDerivedDimCandidate[]
  >;
  readonly placeholderPrefixOnlyLengths: readonly number[];
  readonly pendingPlaceholderByPrefixSuffix: Map<string, SuffixBucketGroup>;
  readonly placeholderPrefixSuffixLengths: readonly number[];
  readonly pendingPlaceholderBySuffixOnly: Map<
    string,
    SvdDerivedDimCandidate[]
  >;
  readonly placeholderSuffixOnlyLengths: readonly number[];
  pendingWildcardDerived: SvdDerivedDimCandidate[];
  readonly scopeDerivedDimCache: Map<
    Element | null,
    Map<string, ResolvedInheritedDim | null>
  >;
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
  derivedLookupDepth: number;
  deferredLookupCount: number;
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
  derivedLookupDepth: 0,
  deferredLookupCount: 0,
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

const pushGroupedCandidate = (
  map: Map<string, SvdDerivedDimCandidate[]>,
  lengths: Set<number>,
  key: string,
  candidate: SvdDerivedDimCandidate,
): void => {
  const bucket = map.get(key);
  if (bucket !== undefined) {
    bucket.push(candidate);
  } else {
    map.set(key, [candidate]);
    lengths.add(key.length);
  }
};

const getOrBuildElementIndex = (
  elements: readonly Element[],
  caches: SvdTreeCaches,
): SvdElementNameIndex => {
  const cached = caches.elementIndexCache.get(elements);
  if (cached !== undefined) return cached;
  const exactByName = new Map<string, IndexedElementHit>();
  const dimCandidates: SvdDimCandidate[] = [];
  const pendingPlainDerivedByRawName = new Map<
    string,
    SvdDerivedDimCandidate[]
  >();
  const plainLengths = new Set<number>();
  const pendingPlaceholderByPrefixOnly = new Map<
    string,
    SvdDerivedDimCandidate[]
  >();
  const prefixOnlyLengths = new Set<number>();
  const rawPrefixSuffix = new Map<
    string,
    {
      readonly bySuffix: Map<string, SvdDerivedDimCandidate[]>;
      readonly suffixLengths: Set<number>;
    }
  >();
  const prefixSuffixLengths = new Set<number>();
  const pendingPlaceholderBySuffixOnly = new Map<
    string,
    SvdDerivedDimCandidate[]
  >();
  const suffixOnlyLengths = new Set<number>();
  const pendingWildcardDerived: SvdDerivedDimCandidate[] = [];
  let minDerived = Number.POSITIVE_INFINITY;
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
        if (order < minDerived) minDerived = order;
        const firstPlaceholder = rawName.indexOf("%s");
        if (firstPlaceholder < 0) {
          pushGroupedCandidate(
            pendingPlainDerivedByRawName,
            plainLengths,
            rawName,
            {
              element,
              order,
              rawName,
              derivedFrom,
              resolved: false,
            },
          );
        } else {
          const lastPlaceholder = rawName.lastIndexOf("%s");
          const placeholderPrefix = rawName.slice(0, firstPlaceholder);
          const placeholderSuffix = rawName.slice(lastPlaceholder + 2);
          const candidate: SvdDerivedDimCandidate = {
            element,
            order,
            rawName,
            derivedFrom,
            resolved: false,
          };
          if (placeholderPrefix.length > 0 && placeholderSuffix.length > 0) {
            let group = rawPrefixSuffix.get(placeholderPrefix);
            if (group === undefined) {
              group = { bySuffix: new Map(), suffixLengths: new Set() };
              rawPrefixSuffix.set(placeholderPrefix, group);
              prefixSuffixLengths.add(placeholderPrefix.length);
            }
            pushGroupedCandidate(
              group.bySuffix,
              group.suffixLengths,
              placeholderSuffix,
              candidate,
            );
          } else if (placeholderPrefix.length > 0) {
            pushGroupedCandidate(
              pendingPlaceholderByPrefixOnly,
              prefixOnlyLengths,
              placeholderPrefix,
              candidate,
            );
          } else if (placeholderSuffix.length > 0) {
            pushGroupedCandidate(
              pendingPlaceholderBySuffixOnly,
              suffixOnlyLengths,
              placeholderSuffix,
              candidate,
            );
          } else {
            pendingWildcardDerived.push(candidate);
          }
        }
      }
    }
  }
  const minDirect = dimCandidates[0]?.order ?? Number.POSITIVE_INFINITY;
  const sortAsc = (set: ReadonlySet<number>): readonly number[] =>
    Array.from(set).sort((a, b) => a - b);
  const pendingPlaceholderByPrefixSuffix = new Map<string, SuffixBucketGroup>();
  for (const [prefix, rawGroup] of rawPrefixSuffix) {
    pendingPlaceholderByPrefixSuffix.set(prefix, {
      bySuffix: rawGroup.bySuffix,
      suffixLengths: sortAsc(rawGroup.suffixLengths),
    });
  }
  const built: SvdElementNameIndex = {
    exactByName,
    dimCandidates,
    minDirectDimOrder: minDirect,
    minDimOrder: Math.min(minDirect, minDerived),
    directDimByName: dimCandidates.length === 0 ? new Map() : null,
    derivedDimByName: new Map(),
    resolvedLookupCache: new Map(),
    pendingPlainDerivedByRawName,
    plainDerivedLengths: sortAsc(plainLengths),
    pendingPlaceholderByPrefixOnly,
    placeholderPrefixOnlyLengths: sortAsc(prefixOnlyLengths),
    pendingPlaceholderByPrefixSuffix,
    placeholderPrefixSuffixLengths: sortAsc(prefixSuffixLengths),
    pendingPlaceholderBySuffixOnly,
    placeholderSuffixOnlyLengths: sortAsc(suffixOnlyLengths),
    pendingWildcardDerived,
    scopeDerivedDimCache: new Map(),
  };
  caches.elementIndexCache.set(elements, built);
  return built;
};

export type SvdDerivedTargetResolver = (
  element: Element,
  derivedRef: string,
  isFirstHop: boolean,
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

type InheritedDimOutcome =
  | { readonly kind: "resolved"; readonly dim: ResolvedInheritedDim | null }
  | { readonly kind: "deferred" };

const resolveInheritedElementDim = (
  startElement: Element,
  firstDerivedRef: string,
  resolveDerived: SvdDerivedTargetResolver,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
  scopeCache: Map<string, ResolvedInheritedDim | null>,
): Result<InheritedDimOutcome, SvdTreeParseError> => {
  if (caches.resolvedDimCache.has(startElement)) {
    return ok({
      kind: "resolved",
      dim: caches.resolvedDimCache.get(startElement) ?? null,
    });
  }
  if (caches.resolvingDimElements.has(startElement)) {
    caches.deferredLookupCount += 1;
    return ok({ kind: "deferred" });
  }
  const scopeKey = `${startElement.localName}:${firstDerivedRef}`;
  if (scopeCache.has(scopeKey)) {
    const baseDim = scopeCache.get(scopeKey) ?? null;
    const effective =
      baseDim === null
        ? null
        : {
            count: baseDim.count,
            tokenSource: hasCachedSvdOwnDimIndex(startElement, caches)
              ? startElement
              : baseDim.tokenSource,
          };
    caches.resolvedDimCache.set(startElement, effective);
    return ok({ kind: "resolved", dim: effective });
  }
  const rawName = readCachedSvdItemIdentity(startElement, caches).rawName ?? "";
  const entryDepth = caches.derivedLookupDepth;
  const deferredBefore = caches.deferredLookupCount;
  caches.resolvingDimElements.add(startElement);
  const visited = new Set<Element>([startElement]);
  const chain: Element[] = [startElement];
  let ref: string | null = firstDerivedRef;
  let baseFound: ResolvedInheritedDim | null = null;
  let hitCycle = false;
  let deferred = false;
  try {
    while (ref !== null) {
      if (caches.derivedLookupDepth + 1 > SVD_DERIVED_DEPTH_LIMIT) {
        return err(
          malformedInput(
            "cmsis-svd",
            `CMSIS-SVD ${startElement.localName} '${rawName}' derivedFrom chain exceeds maximum depth ${String(SVD_DERIVED_DEPTH_LIMIT)}.`,
          ),
        );
      }
      const hopErr = budgets.chargeSteps(1);
      if (hopErr !== null) return err(hopErr);
      const current = chain[chain.length - 1]!;
      const hopDeferredBefore = caches.deferredLookupCount;
      caches.derivedLookupDepth += 1;
      const hitRes = resolveDerived(current, ref, chain.length === 1);
      if (!hitRes.ok) return hitRes;
      const hit = hitRes.value;
      if (hit === null) {
        if (caches.deferredLookupCount > hopDeferredBefore) {
          deferred = true;
        }
        break;
      }
      if (hit.matchedAsInstance) break;
      const targetEl = hit.element;
      if (targetEl.localName !== startElement.localName) break;
      if (visited.has(targetEl)) {
        hitCycle = true;
        break;
      }
      if (caches.resolvingDimElements.has(targetEl)) {
        caches.deferredLookupCount += 1;
        deferred = true;
        break;
      }
      const ownDim = readCachedSvdDimSpec(targetEl, caches);
      if (ownDim.kind === "valid") {
        baseFound = {
          count: ownDim.spec.dim,
          tokenSource: ownDim.spec.sourceElement,
        };
        break;
      }
      if (ownDim.kind === "invalid") break;
      const cachedTarget = caches.resolvedDimCache.get(targetEl);
      if (cachedTarget !== undefined) {
        baseFound = cachedTarget;
        break;
      }
      visited.add(targetEl);
      caches.resolvingDimElements.add(targetEl);
      chain.push(targetEl);
      ref = readCachedSvdDerivedFrom(targetEl, caches);
    }
  } finally {
    caches.derivedLookupDepth = entryDepth;
    for (const node of chain) {
      caches.resolvingDimElements.delete(node);
    }
  }
  if (
    deferred ||
    (baseFound === null && caches.deferredLookupCount > deferredBefore)
  ) {
    return ok({ kind: "deferred" });
  }
  let inherited = baseFound;
  for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
    const node = chain[idx]!;
    const nodeEffective =
      inherited === null
        ? null
        : {
            count: inherited.count,
            tokenSource: hasCachedSvdOwnDimIndex(node, caches)
              ? node
              : inherited.tokenSource,
          };
    if (!hitCycle || idx === 0) {
      caches.resolvedDimCache.set(node, nodeEffective);
    }
    inherited = nodeEffective;
  }
  if (!hitCycle) {
    const targetInherited =
      chain.length > 1
        ? (caches.resolvedDimCache.get(chain[1]!) ?? null)
        : baseFound;
    scopeCache.set(scopeKey, targetInherited);
  }
  return ok({ kind: "resolved", dim: inherited });
};

const populateDirectDimLookup = (
  index: SvdElementNameIndex,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
): Result<ReadonlyMap<string, IndexedElementHit>, SvdTreeParseError> => {
  if (index.directDimByName !== null) return ok(index.directDimByName);
  const builtDim = new Map<string, IndexedElementHit>();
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
  index.directDimByName = builtDim;
  return ok(builtDim);
};

const getOrCreateScopeDerivedDimCache = (
  index: SvdElementNameIndex,
  element: Element,
  caches: SvdTreeCaches,
): Map<string, ResolvedInheritedDim | null> => {
  const ownerRoot = getOwningRegistersRoot(element, caches);
  let scopeCache = index.scopeDerivedDimCache.get(ownerRoot);
  if (scopeCache === undefined) {
    scopeCache = new Map();
    index.scopeDerivedDimCache.set(ownerRoot, scopeCache);
  }
  return scopeCache;
};

const resolveAndIndexDerivedCandidate = (
  index: SvdElementNameIndex,
  candidate: SvdDerivedDimCandidate,
  resolveDerived: SvdDerivedTargetResolver,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
): Result<"resolved" | "deferred", SvdTreeParseError> => {
  if (candidate.resolved) return ok("resolved");
  const scopeCache = getOrCreateScopeDerivedDimCache(
    index,
    candidate.element,
    caches,
  );
  const inhRes = resolveInheritedElementDim(
    candidate.element,
    candidate.derivedFrom,
    resolveDerived,
    budgets,
    caches,
    scopeCache,
  );
  if (!inhRes.ok) return inhRes;
  if (inhRes.value.kind === "deferred") {
    return ok("deferred");
  }
  if (inhRes.value.dim !== null) {
    const ins = insertExpandedDimCandidate(
      index.derivedDimByName,
      {
        element: candidate.element,
        order: candidate.order,
        rawName: candidate.rawName,
        count: inhRes.value.dim.count,
        tokenSource: inhRes.value.dim.tokenSource,
      },
      budgets,
      caches,
    );
    if (!ins.ok) return ins;
  }
  candidate.resolved = true;
  return ok("resolved");
};

const resolveMatchingCandidatesInBucket = (
  index: SvdElementNameIndex,
  bucket: readonly SvdDerivedDimCandidate[],
  bestOrder: number,
  resolveDerived: SvdDerivedTargetResolver,
  budgets: SvdTreeBudgets,
  caches: SvdTreeCaches,
): Result<boolean, SvdTreeParseError> => {
  let resolvedAny = false;
  let deferredVisits = 0;
  for (const candidate of bucket) {
    if (candidate.order >= bestOrder) break;
    if (candidate.resolved) continue;
    if (caches.resolvingDimElements.has(candidate.element)) {
      caches.deferredLookupCount += 1;
      deferredVisits += 1;
      continue;
    }
    const res = resolveAndIndexDerivedCandidate(
      index,
      candidate,
      resolveDerived,
      budgets,
      caches,
    );
    if (!res.ok) return res;
    if (res.value === "resolved") {
      resolvedAny = true;
    } else {
      deferredVisits += 1;
    }
  }
  if (deferredVisits >= 16) {
    const stepErr = budgets.chargeSteps(deferredVisits >> 4);
    if (stepErr !== null) return err(stepErr);
  }
  return ok(resolvedAny);
};

const compactBucketMapKey = (
  map: Map<string, SvdDerivedDimCandidate[]>,
  key: string,
): void => {
  const current = map.get(key);
  if (current === undefined) return;
  const remaining = current.filter((candidate) => !candidate.resolved);
  if (remaining.length === 0) {
    map.delete(key);
  } else if (remaining.length !== current.length) {
    map.set(key, remaining);
  }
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
  if (
    resolveDerived !== undefined &&
    index.resolvedLookupCache.has(targetName)
  ) {
    return ok(index.resolvedLookupCache.get(targetName));
  }
  const exact = index.exactByName.get(targetName);
  if (exact !== undefined && exact.order <= index.minDimOrder) {
    const hit: SvdLookupHit = {
      element: exact.element,
      matchedAsInstance: false,
    };
    if (resolveDerived !== undefined) {
      index.resolvedLookupCache.set(targetName, hit);
    }
    return ok(hit);
  }

  const deferredAtStart = caches.deferredLookupCount;
  let bestOrder = exact?.order ?? Number.POSITIVE_INFINITY;
  let bestDimHit: IndexedElementHit | undefined;

  if (index.dimCandidates.length > 0 && index.minDirectDimOrder < bestOrder) {
    const directRes = populateDirectDimLookup(index, budgets, caches);
    if (!directRes.ok) return directRes;
    const directHit = directRes.value.get(targetName);
    if (directHit !== undefined && directHit.order < bestOrder) {
      bestOrder = directHit.order;
      bestDimHit = directHit;
    }
  }

  if (resolveDerived !== undefined) {
    const existingDerived = index.derivedDimByName.get(targetName);
    if (existingDerived !== undefined && existingDerived.order < bestOrder) {
      bestOrder = existingDerived.order;
      bestDimHit = existingDerived;
    }

    let bucketProbes = 0;

    if (index.pendingPlainDerivedByRawName.size > 0) {
      for (const len of index.plainDerivedLengths) {
        if (len > targetName.length) break;
        bucketProbes += 1;
        const prefix = targetName.slice(0, len);
        const bucket = index.pendingPlainDerivedByRawName.get(prefix);
        if (bucket === undefined) continue;
        const res = resolveMatchingCandidatesInBucket(
          index,
          bucket,
          bestOrder,
          resolveDerived,
          budgets,
          caches,
        );
        if (!res.ok) return res;
        if (res.value) {
          compactBucketMapKey(index.pendingPlainDerivedByRawName, prefix);
        }
      }
    }

    if (index.pendingPlaceholderByPrefixOnly.size > 0) {
      for (const len of index.placeholderPrefixOnlyLengths) {
        if (len > targetName.length) break;
        bucketProbes += 1;
        const prefix = targetName.slice(0, len);
        const bucket = index.pendingPlaceholderByPrefixOnly.get(prefix);
        if (bucket === undefined) continue;
        const res = resolveMatchingCandidatesInBucket(
          index,
          bucket,
          bestOrder,
          resolveDerived,
          budgets,
          caches,
        );
        if (!res.ok) return res;
        if (res.value) {
          compactBucketMapKey(index.pendingPlaceholderByPrefixOnly, prefix);
        }
      }
    }

    if (index.pendingPlaceholderByPrefixSuffix.size > 0) {
      for (const pLen of index.placeholderPrefixSuffixLengths) {
        if (pLen > targetName.length) break;
        bucketProbes += 1;
        const prefix = targetName.slice(0, pLen);
        const group = index.pendingPlaceholderByPrefixSuffix.get(prefix);
        if (group === undefined) continue;
        const maxSuffixLen = targetName.length - pLen;
        for (const sLen of group.suffixLengths) {
          if (sLen > maxSuffixLen) break;
          bucketProbes += 1;
          const suffix = targetName.slice(targetName.length - sLen);
          const bucket = group.bySuffix.get(suffix);
          if (bucket === undefined) continue;
          const res = resolveMatchingCandidatesInBucket(
            index,
            bucket,
            bestOrder,
            resolveDerived,
            budgets,
            caches,
          );
          if (!res.ok) return res;
          if (res.value) {
            compactBucketMapKey(group.bySuffix, suffix);
          }
        }
        if (group.bySuffix.size === 0) {
          index.pendingPlaceholderByPrefixSuffix.delete(prefix);
        }
      }
    }

    if (index.pendingPlaceholderBySuffixOnly.size > 0) {
      for (const len of index.placeholderSuffixOnlyLengths) {
        if (len > targetName.length) break;
        bucketProbes += 1;
        const suffix = targetName.slice(targetName.length - len);
        const bucket = index.pendingPlaceholderBySuffixOnly.get(suffix);
        if (bucket === undefined) continue;
        const res = resolveMatchingCandidatesInBucket(
          index,
          bucket,
          bestOrder,
          resolveDerived,
          budgets,
          caches,
        );
        if (!res.ok) return res;
        if (res.value) {
          compactBucketMapKey(index.pendingPlaceholderBySuffixOnly, suffix);
        }
      }
    }

    if (bucketProbes >= 32) {
      const probeErr = budgets.chargeSteps(bucketProbes >> 5);
      if (probeErr !== null) return err(probeErr);
    }

    if (index.pendingWildcardDerived.length > 0) {
      const snapshot = index.pendingWildcardDerived;
      const res = resolveMatchingCandidatesInBucket(
        index,
        snapshot,
        bestOrder,
        resolveDerived,
        budgets,
        caches,
      );
      if (!res.ok) return res;
      if (res.value) {
        index.pendingWildcardDerived = index.pendingWildcardDerived.filter(
          (candidate) => !candidate.resolved,
        );
      }
    }

    const updatedDerived = index.derivedDimByName.get(targetName);
    if (updatedDerived !== undefined && updatedDerived.order < bestOrder) {
      bestOrder = updatedDerived.order;
      bestDimHit = updatedDerived;
    }
  }

  const finalHit: SvdLookupHit | undefined =
    exact !== undefined &&
    (bestDimHit === undefined || exact.order <= bestDimHit.order)
      ? { element: exact.element, matchedAsInstance: false }
      : bestDimHit === undefined
        ? undefined
        : { element: bestDimHit.element, matchedAsInstance: true };

  if (
    resolveDerived !== undefined &&
    caches.deferredLookupCount === deferredAtStart
  ) {
    index.resolvedLookupCache.set(targetName, finalHit);
  }
  return ok(finalHit);
};
