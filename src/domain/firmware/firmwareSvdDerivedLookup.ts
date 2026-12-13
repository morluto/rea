import type { Element } from "@xmldom/xmldom";
import { err, ok, type Result } from "../result.js";
import { isXmlElement } from "../xmlDocument.js";
import {
  findIndexedSvdElementByName,
  getOwningRegistersRoot,
  getPeripheralRegistersEl,
  getPrunedSvdTreeChildren,
  mergeSvdTreeChildren,
  readCachedSvdDerivedFrom,
  type SvdDerivedTargetResolver,
  type SvdLookupHit,
  type SvdTreeBudgets,
  type SvdTreeCaches,
  type SvdTreeParseError,
} from "./firmwareSvdDim.js";

export interface DerivedLookupContext {
  readonly currentChildren: readonly Element[];
  readonly rootChildren: readonly Element[];
  readonly peripheralElements: readonly Element[];
  readonly budgets: SvdTreeBudgets;
  readonly caches: SvdTreeCaches;
}

/**
 * Resolve a `<peripheral>` element's effective register/cluster declaration
 * list by merging its inherited `derivedFrom` ancestor declarations with its
 * own child overrides once and memoizing the result per peripheral element.
 */
export const resolvePeripheralMergedChildren = (
  startPeripheral: Element,
  ctx: Pick<DerivedLookupContext, "peripheralElements" | "budgets" | "caches">,
): Result<readonly Element[], SvdTreeParseError> => {
  const cached = ctx.caches.peripheralMergedChildrenCache.get(startPeripheral);
  if (cached !== undefined) return ok(cached);

  const chain: Element[] = [];
  const inChain = new Set<Element>();
  let cursor: Element | undefined = startPeripheral;
  while (
    cursor !== undefined &&
    !ctx.caches.peripheralMergedChildrenCache.has(cursor)
  ) {
    if (inChain.has(cursor)) break;
    inChain.add(cursor);
    chain.push(cursor);
    const parentRef = readCachedSvdDerivedFrom(cursor, ctx.caches);
    if (parentRef === null) break;
    const stepErr = ctx.budgets.chargeSteps(1);
    if (stepErr !== null) return err(stepErr);
    const parentHit = findIndexedSvdElementByName(
      ctx.peripheralElements,
      parentRef,
      ctx.budgets,
      ctx.caches,
    );
    if (!parentHit.ok) return parentHit;
    cursor = parentHit.value?.element;
  }

  for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
    const pEl = chain[idx]!;
    const parentRef = readCachedSvdDerivedFrom(pEl, ctx.caches);
    let inherited: readonly Element[] = [];
    if (parentRef !== null) {
      const parentHit = findIndexedSvdElementByName(
        ctx.peripheralElements,
        parentRef,
        ctx.budgets,
        ctx.caches,
      );
      if (!parentHit.ok) return parentHit;
      if (parentHit.value !== undefined) {
        inherited =
          ctx.caches.peripheralMergedChildrenCache.get(
            parentHit.value.element,
          ) ?? [];
      }
    }
    const regsEl = getPeripheralRegistersEl(pEl, ctx.caches);
    let ownChildren: readonly Element[] = [];
    if (regsEl !== undefined) {
      const ownRes = getPrunedSvdTreeChildren(
        regsEl,
        ctx.caches,
        ctx.budgets.chargeSteps,
      );
      if (!ownRes.ok) return ownRes;
      ownChildren = ownRes.value;
    }
    const mergedRes =
      ownChildren.length === 0
        ? ok(inherited)
        : inherited.length === 0
          ? ok(ownChildren)
          : mergeSvdTreeChildren(
              inherited,
              ownChildren,
              ctx.budgets.chargeSteps,
              ctx.caches,
            );
    if (!mergedRes.ok) return mergedRes;
    ctx.caches.peripheralMergedChildrenCache.set(pEl, mergedRes.value);
  }

  return ok(
    ctx.caches.peripheralMergedChildrenCache.get(startPeripheral) ?? [],
  );
};

const makeDerivedTargetResolver =
  (
    scopeChildren: readonly Element[],
    ctx: DerivedLookupContext,
  ): SvdDerivedTargetResolver =>
  (element, derivedRef, isFirstHop) => {
    let currentChildren = scopeChildren;
    if (!isFirstHop) {
      if (element.parentNode !== null && isXmlElement(element.parentNode)) {
        const parentEl = element.parentNode;
        const sibRes =
          parentEl.localName === "registers" &&
          parentEl.parentNode !== null &&
          isXmlElement(parentEl.parentNode) &&
          parentEl.parentNode.localName === "peripheral"
            ? resolvePeripheralMergedChildren(parentEl.parentNode, ctx)
            : getPrunedSvdTreeChildren(
                parentEl,
                ctx.caches,
                ctx.budgets.chargeSteps,
              );
        if (!sibRes.ok) return sibRes;
        currentChildren = sibRes.value;
      } else {
        currentChildren = [];
      }
    }
    let rootChildren = ctx.rootChildren;
    const ownerRoot = getOwningRegistersRoot(element, ctx.caches);
    if (ownerRoot !== null) {
      const ownRootRes =
        ownerRoot.parentNode !== null &&
        isXmlElement(ownerRoot.parentNode) &&
        ownerRoot.parentNode.localName === "peripheral"
          ? resolvePeripheralMergedChildren(ownerRoot.parentNode, ctx)
          : getPrunedSvdTreeChildren(
              ownerRoot,
              ctx.caches,
              ctx.budgets.chargeSteps,
            );
      if (!ownRootRes.ok) return ownRootRes;
      rootChildren = ownRootRes.value;
    }
    return lookupSvdDerivedTarget(derivedRef, {
      ...ctx,
      currentChildren,
      rootChildren,
    });
  };

const resolveScopedRootElement = (
  firstPart: string,
  hasMoreParts: boolean,
  ctx: DerivedLookupContext,
): Result<
  | { readonly kind: "hit"; readonly hit: SvdLookupHit }
  | { readonly kind: "children"; readonly children: readonly Element[] }
  | { readonly kind: "none" },
  SvdTreeParseError
> => {
  const sibHit = findIndexedSvdElementByName(
    ctx.currentChildren,
    firstPart,
    ctx.budgets,
    ctx.caches,
    makeDerivedTargetResolver(ctx.currentChildren, ctx),
  );
  if (!sibHit.ok) return sibHit;
  if (sibHit.value?.element.localName === "cluster") {
    if (!hasMoreParts) return ok({ kind: "hit", hit: sibHit.value });
    const chRes = getPrunedSvdTreeChildren(
      sibHit.value.element,
      ctx.caches,
      ctx.budgets.chargeSteps,
    );
    return chRes.ok ? ok({ kind: "children", children: chRes.value }) : chRes;
  }
  if (ctx.rootChildren !== ctx.currentChildren) {
    const rootFirst = findIndexedSvdElementByName(
      ctx.rootChildren,
      firstPart,
      ctx.budgets,
      ctx.caches,
      makeDerivedTargetResolver(ctx.rootChildren, ctx),
    );
    if (!rootFirst.ok) return rootFirst;
    if (rootFirst.value?.element.localName === "cluster") {
      if (!hasMoreParts) return ok({ kind: "hit", hit: rootFirst.value });
      const chRes = getPrunedSvdTreeChildren(
        rootFirst.value.element,
        ctx.caches,
        ctx.budgets.chargeSteps,
      );
      return chRes.ok ? ok({ kind: "children", children: chRes.value }) : chRes;
    }
  }
  const periphHit = findIndexedSvdElementByName(
    ctx.peripheralElements,
    firstPart,
    ctx.budgets,
    ctx.caches,
  );
  if (!periphHit.ok) return periphHit;
  if (periphHit.value === undefined) return ok({ kind: "none" });
  const mergedRes = resolvePeripheralMergedChildren(
    periphHit.value.element,
    ctx,
  );
  if (!mergedRes.ok) return mergedRes;
  return ok(
    mergedRes.value.length === 0
      ? { kind: "none" }
      : { kind: "children", children: mergedRes.value },
  );
};

/** Resolve a CMSIS-SVD local or dotted `derivedFrom` path, preserving template vs instance identity. */
export const lookupSvdDerivedTarget = (
  ref: string,
  ctx: DerivedLookupContext,
): Result<SvdLookupHit | null, SvdTreeParseError> => {
  if (!ref.includes(".")) {
    const localHit = findIndexedSvdElementByName(
      ctx.currentChildren,
      ref,
      ctx.budgets,
      ctx.caches,
      makeDerivedTargetResolver(ctx.currentChildren, ctx),
    );
    if (!localHit.ok) return localHit;
    if (localHit.value !== undefined) return ok(localHit.value);
    if (ctx.rootChildren === ctx.currentChildren) return ok(null);
    const rootHit = findIndexedSvdElementByName(
      ctx.rootChildren,
      ref,
      ctx.budgets,
      ctx.caches,
      makeDerivedTargetResolver(ctx.rootChildren, ctx),
    );
    return rootHit.ok ? ok(rootHit.value ?? null) : rootHit;
  }
  const parts = ref.split(".").filter((part) => part.length > 0);
  if (parts.length === 0) return ok(null);
  const startRes = resolveScopedRootElement(parts[0]!, parts.length > 1, ctx);
  if (!startRes.ok) return startRes;
  if (startRes.value.kind === "none") return ok(null);
  if (startRes.value.kind === "hit") return ok(startRes.value.hit);

  let currentChildren = startRes.value.children;
  for (let idx = 1; idx < parts.length; idx += 1) {
    const hit = findIndexedSvdElementByName(
      currentChildren,
      parts[idx]!,
      ctx.budgets,
      ctx.caches,
      makeDerivedTargetResolver(currentChildren, ctx),
    );
    if (!hit.ok) return hit;
    if (hit.value === undefined) return ok(null);
    if (idx < parts.length - 1) {
      if (hit.value.element.localName !== "cluster") return ok(null);
      const childrenRes = getPrunedSvdTreeChildren(
        hit.value.element,
        ctx.caches,
        ctx.budgets.chargeSteps,
      );
      if (!childrenRes.ok) return childrenRes;
      currentChildren = childrenRes.value;
    } else {
      return ok(hit.value);
    }
  }
  return ok(null);
};
