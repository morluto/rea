import type { Element } from "@xmldom/xmldom";
import { ok, type Result } from "../result.js";
import {
  findIndexedSvdElementByName,
  getPeripheralRegistersEl,
  getPrunedSvdTreeChildren,
  type SvdCharCharger,
  type SvdLookupHit,
  type SvdTreeCaches,
  type SvdTreeParseError,
} from "./firmwareSvdDim.js";

export interface DerivedLookupContext {
  readonly currentChildren: readonly Element[];
  readonly rootChildren: readonly Element[];
  readonly peripheralElements: readonly Element[];
  readonly chargeChars: SvdCharCharger;
  readonly caches: SvdTreeCaches;
  readonly workItemCost: number;
}

const resolveScopedRootElement = (
  firstPart: string,
  hasMoreParts: boolean,
  ctx: DerivedLookupContext,
): Result<
  | { readonly kind: "hit"; readonly hit: SvdLookupHit }
  | { readonly kind: "container"; readonly container: Element }
  | { readonly kind: "none" },
  SvdTreeParseError
> => {
  const sibHit = findIndexedSvdElementByName(
    ctx.currentChildren,
    firstPart,
    ctx.chargeChars,
    ctx.caches,
    ctx.workItemCost,
  );
  if (!sibHit.ok) return sibHit;
  if (sibHit.value?.element.localName === "cluster") {
    return ok(
      hasMoreParts
        ? { kind: "container", container: sibHit.value.element }
        : { kind: "hit", hit: sibHit.value },
    );
  }
  if (ctx.rootChildren !== ctx.currentChildren) {
    const rootFirst = findIndexedSvdElementByName(
      ctx.rootChildren,
      firstPart,
      ctx.chargeChars,
      ctx.caches,
      ctx.workItemCost,
    );
    if (!rootFirst.ok) return rootFirst;
    if (rootFirst.value?.element.localName === "cluster") {
      return ok(
        hasMoreParts
          ? { kind: "container", container: rootFirst.value.element }
          : { kind: "hit", hit: rootFirst.value },
      );
    }
  }
  const periphHit = findIndexedSvdElementByName(
    ctx.peripheralElements,
    firstPart,
    ctx.chargeChars,
    ctx.caches,
    ctx.workItemCost,
  );
  if (!periphHit.ok) return periphHit;
  const regsEl =
    periphHit.value === undefined
      ? undefined
      : getPeripheralRegistersEl(periphHit.value.element, ctx.caches);
  return ok(
    regsEl === undefined
      ? { kind: "none" }
      : { kind: "container", container: regsEl },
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
      ctx.chargeChars,
      ctx.caches,
      ctx.workItemCost,
    );
    if (!localHit.ok) return localHit;
    if (localHit.value !== undefined) return ok(localHit.value);
    if (ctx.rootChildren === ctx.currentChildren) return ok(null);
    const rootHit = findIndexedSvdElementByName(
      ctx.rootChildren,
      ref,
      ctx.chargeChars,
      ctx.caches,
      ctx.workItemCost,
    );
    return rootHit.ok ? ok(rootHit.value ?? null) : rootHit;
  }
  const parts = ref.split(".").filter((part) => part.length > 0);
  if (parts.length === 0) return ok(null);
  const startRes = resolveScopedRootElement(parts[0]!, parts.length > 1, ctx);
  if (!startRes.ok) return startRes;
  if (startRes.value.kind === "none") return ok(null);
  if (startRes.value.kind === "hit") return ok(startRes.value.hit);

  let cursorEl = startRes.value.container;
  for (let idx = 1; idx < parts.length; idx += 1) {
    const childrenRes = getPrunedSvdTreeChildren(
      cursorEl,
      ctx.caches,
      ctx.chargeChars,
    );
    if (!childrenRes.ok) return childrenRes;
    const hit = findIndexedSvdElementByName(
      childrenRes.value,
      parts[idx]!,
      ctx.chargeChars,
      ctx.caches,
      ctx.workItemCost,
    );
    if (!hit.ok) return hit;
    if (hit.value === undefined) return ok(null);
    if (idx < parts.length - 1) {
      if (hit.value.element.localName !== "cluster") return ok(null);
      cursorEl = hit.value.element;
    } else {
      return ok(hit.value);
    }
  }
  return ok(null);
};
