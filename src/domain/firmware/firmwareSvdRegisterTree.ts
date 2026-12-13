import type { Element } from "@xmldom/xmldom";
import { malformedInput } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { isXmlElement } from "../xmlDocument.js";
import {
  lookupSvdDerivedTarget,
  resolvePeripheralMergedChildren,
  type DerivedLookupContext,
} from "./firmwareSvdDerivedLookup.js";
import {
  CHAR_COST_PER_WORK_ITEM,
  countSvdDimPlaceholders,
  formatSvdDimName,
  getOwningPeripheralName,
  getOwningRegistersRoot,
  getPrunedSvdTreeChildren,
  hasCachedSvdOwnDimIndex,
  mergeSvdTreeChildren,
  normalizedSvdDescription,
  projectedSvdDimNameLength,
  readCachedSvdAccess,
  readCachedSvdBitWidth,
  readCachedSvdDerivedFrom,
  readCachedSvdDimSpec,
  readCachedSvdItemIdentity,
  resolveSvdDimTokens,
  SVD_DERIVED_DEPTH_LIMIT,
  type ParsedSvdDimSpec,
  type SvdDimParseOutcome,
  type SvdExpandedRegister,
  type SvdRegisterAccess,
  type SvdTreeBudgets,
  type SvdTreeCaches,
  type SvdTreeParseError,
} from "./firmwareSvdDim.js";

const MAX_SKIPPED_DIAGNOSTICS = 32;
// not-an-allowance: structural recursion depth guard for nested CMSIS-SVD <cluster> hierarchies
const SVD_CLUSTER_DEPTH_LIMIT = SVD_DERIVED_DEPTH_LIMIT;

interface ChainNode {
  readonly element: Element;
  readonly crossedInstanceBefore: boolean;
}

const walkDerivedChain = (spec: {
  readonly itemEl: Element;
  readonly tag: "register" | "cluster";
  readonly rawName: string;
  readonly firstDerived: string;
  readonly ctx: DerivedLookupContext;
}): Result<readonly ChainNode[], SvdTreeParseError> => {
  const { itemEl, tag, rawName, ctx } = spec;
  const chain: ChainNode[] = [
    { element: itemEl, crossedInstanceBefore: false },
  ];
  const visited = new Set<Element>([itemEl]);
  let nextRef: string | null = spec.firstDerived;
  let scopeChildren: readonly Element[] = ctx.currentChildren;
  let scopeRootChildren: readonly Element[] = ctx.rootChildren;
  const itemRoot = getOwningRegistersRoot(itemEl, ctx.caches);
  if (itemRoot !== null) {
    const ownRootRes = getPrunedSvdTreeChildren(
      itemRoot,
      ctx.caches,
      ctx.budgets.chargeSteps,
    );
    if (!ownRootRes.ok) return ownRootRes;
    scopeRootChildren = ownRootRes.value;
  }
  let crossedInstance = false;

  while (nextRef !== null) {
    const stepErr = ctx.budgets.chargeSteps(1);
    if (stepErr !== null) return err(stepErr);
    const refCharErr = ctx.budgets.chargeChars(nextRef.length);
    if (refCharErr !== null) return err(refCharErr);
    if (chain.length > SVD_CLUSTER_DEPTH_LIMIT) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD ${tag} '${rawName}' derivedFrom chain exceeds maximum depth ${String(SVD_CLUSTER_DEPTH_LIMIT)}.`,
        ),
      );
    }
    const targetRes = lookupSvdDerivedTarget(nextRef, {
      ...ctx,
      currentChildren: scopeChildren,
      rootChildren: scopeRootChildren,
    });
    if (!targetRes.ok) return targetRes;
    const hit = targetRes.value;
    if (hit === null || hit.element.localName !== tag) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD ${tag} '${rawName}' references unknown derivedFrom '${nextRef}'.`,
        ),
      );
    }
    if (visited.has(hit.element)) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD ${tag} '${rawName}' has cyclic derivedFrom '${nextRef}'.`,
        ),
      );
    }
    visited.add(hit.element);
    if (hit.matchedAsInstance) crossedInstance = true;
    chain.push({
      element: hit.element,
      crossedInstanceBefore: crossedInstance,
    });
    nextRef = readCachedSvdDerivedFrom(hit.element, ctx.caches);
    if (nextRef === null) break;

    if (
      hit.element.parentNode !== null &&
      isXmlElement(hit.element.parentNode)
    ) {
      const sibRes = getPrunedSvdTreeChildren(
        hit.element.parentNode,
        ctx.caches,
        ctx.budgets.chargeSteps,
      );
      if (!sibRes.ok) return sibRes;
      scopeChildren = sibRes.value;
    } else {
      scopeChildren = [];
    }
    const nextRoot = getOwningRegistersRoot(hit.element, ctx.caches);
    if (nextRoot !== null) {
      const nextRootRes =
        nextRoot.parentNode !== null &&
        isXmlElement(nextRoot.parentNode) &&
        nextRoot.parentNode.localName === "peripheral"
          ? resolvePeripheralMergedChildren(nextRoot.parentNode, ctx)
          : getPrunedSvdTreeChildren(
              nextRoot,
              ctx.caches,
              ctx.budgets.chargeSteps,
            );
      if (!nextRootRes.ok) return nextRootRes;
      scopeRootChildren = nextRootRes.value;
    }
  }
  return ok(chain);
};

interface ResolvedTreeTemplate {
  readonly explicitSizeBits: number | null;
  readonly explicitAccess: SvdRegisterAccess | null;
  readonly description: string | null;
  readonly dimOutcome: SvdDimParseOutcome;
  readonly clusterChildren: readonly Element[];
}

const resolveTreeTemplate = (
  itemEl: Element,
  tag: "register" | "cluster",
  rawName: string,
  ctx: DerivedLookupContext,
): Result<ResolvedTreeTemplate, SvdTreeParseError> => {
  const firstDerived = readCachedSvdDerivedFrom(itemEl, ctx.caches);
  if (firstDerived === null) {
    const childrenRes =
      tag === "cluster"
        ? getPrunedSvdTreeChildren(itemEl, ctx.caches, ctx.budgets.chargeSteps)
        : ok<readonly Element[]>([]);
    if (!childrenRes.ok) return childrenRes;
    return ok({
      explicitSizeBits: readCachedSvdBitWidth(itemEl, ctx.caches),
      explicitAccess: readCachedSvdAccess(itemEl, ctx.caches),
      description: normalizedSvdDescription(itemEl, ctx.caches.descCache),
      dimOutcome: readCachedSvdDimSpec(itemEl, ctx.caches),
      clusterChildren: childrenRes.value,
    });
  }

  const chainRes = walkDerivedChain({
    itemEl,
    tag,
    rawName,
    firstDerived,
    ctx,
  });
  if (!chainRes.ok) return chainRes;
  const chain = chainRes.value;

  let explicitSizeBits: number | null = null;
  let explicitAccess: SvdRegisterAccess | null = null;
  let description: string | null = null;
  let dimOutcome: SvdDimParseOutcome = { kind: "none" };
  for (const node of chain) {
    explicitSizeBits ??= readCachedSvdBitWidth(node.element, ctx.caches);
    explicitAccess ??= readCachedSvdAccess(node.element, ctx.caches);
    description ??= normalizedSvdDescription(
      node.element,
      ctx.caches.descCache,
    );
    if (dimOutcome.kind === "none" && !node.crossedInstanceBefore) {
      const candidateDim = readCachedSvdDimSpec(node.element, ctx.caches);
      if (candidateDim.kind !== "none") dimOutcome = candidateDim;
    }
  }
  if (tag !== "cluster") {
    return ok({
      explicitSizeBits,
      explicitAccess,
      description,
      dimOutcome,
      clusterChildren: [],
    });
  }

  let mergedChildren: readonly Element[] = [];
  for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
    const chRes = getPrunedSvdTreeChildren(
      chain[idx]!.element,
      ctx.caches,
      ctx.budgets.chargeSteps,
    );
    if (!chRes.ok) return chRes;
    const nextMerged = mergeSvdTreeChildren(
      mergedChildren,
      chRes.value,
      ctx.budgets.chargeSteps,
      ctx.caches,
    );
    if (!nextMerged.ok) return nextMerged;
    mergedChildren = nextMerged.value;
  }
  return ok({
    explicitSizeBits,
    explicitAccess,
    description,
    dimOutcome,
    clusterChildren: mergedChildren,
  });
};

type ExpandWorkItem =
  | {
      readonly kind: "container";
      readonly children: readonly Element[];
      readonly baseOffset: bigint;
      readonly prefix: string;
      readonly inheritedSizeBits: number | null;
      readonly inheritedAccess: SvdRegisterAccess | null;
      readonly depth: number;
    }
  | {
      readonly kind: "register";
      readonly value: SvdExpandedRegister;
    };

export interface ExpandSvdRegisterTreeContext {
  readonly peripheralName: string;
  readonly peripheralElements: readonly Element[];
  readonly budgets: SvdTreeBudgets;
  readonly caches: SvdTreeCaches;
  readonly skipped: string[];
  readonly includeDescriptions: boolean;
  readonly defaultAccess?: SvdRegisterAccess | null;
}

const projectExpandedChars = (spec: {
  readonly tag: "register" | "cluster";
  readonly rawName: string;
  readonly dimSpec: ParsedSvdDimSpec | null;
  readonly tokens: readonly string[];
  readonly prefixLen: number;
  readonly peripheralNameLen: number;
  readonly desc: string | null;
  readonly includeDescriptions: boolean;
}): number => {
  const count = spec.dimSpec === null ? 1 : spec.dimSpec.dim;
  const placeholderCount =
    spec.dimSpec === null ? 0 : countSvdDimPlaceholders(spec.rawName);
  let total = 0;
  for (let idx = 0; idx < count; idx += 1) {
    const token = spec.tokens[idx] ?? String(idx);
    const nameLen =
      spec.dimSpec === null
        ? spec.rawName.length
        : projectedSvdDimNameLength(spec.rawName, placeholderCount, token);
    if (spec.tag === "cluster") {
      total += spec.prefixLen + nameLen;
    } else {
      const descLen = spec.includeDescriptions
        ? (spec.desc?.length ?? nameLen)
        : 0;
      total += spec.peripheralNameLen + spec.prefixLen + nameLen + descLen + 1;
    }
  }
  return total;
};

const emitTreeItemInstances = (spec: {
  readonly itemEl: Element;
  readonly tag: "register" | "cluster";
  readonly rawName: string;
  readonly offset: bigint;
  readonly resolved: ResolvedTreeTemplate;
  readonly work: Extract<ExpandWorkItem, { readonly kind: "container" }>;
  readonly ctx: ExpandSvdRegisterTreeContext;
  readonly emitted: ExpandWorkItem[];
}): Result<null, SvdTreeParseError> => {
  const { itemEl, tag, rawName, offset, resolved, work, ctx, emitted } = spec;
  if (resolved.dimOutcome.kind === "invalid") {
    if (ctx.skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
      ctx.skipped.push(
        `Skipped SVD ${tag} '${rawName}' with unsupported dim/dimIncrement bounds.`,
      );
    }
    return ok(null);
  }
  const dimSpec =
    resolved.dimOutcome.kind === "valid" ? resolved.dimOutcome.spec : null;
  const count = dimSpec === null ? 1 : dimSpec.dim;
  let tokens: readonly string[] = [""];
  if (dimSpec !== null) {
    const dimIndexOwner = hasCachedSvdOwnDimIndex(itemEl, ctx.caches)
      ? itemEl
      : dimSpec.sourceElement;
    const tokensRes = resolveSvdDimTokens(
      dimIndexOwner,
      count,
      ctx.budgets.chargeChars,
      ctx.caches.dimTokenCache,
    );
    if (!tokensRes.ok) return tokensRes;
    tokens = tokensRes.value;
  }

  const stepErr = ctx.budgets.chargeSteps(
    count,
    tag === "cluster" ? CHAR_COST_PER_WORK_ITEM : 0,
  );
  if (stepErr !== null) return err(stepErr);
  if (tag === "register") {
    const regErr = ctx.budgets.chargeRegisters(count);
    if (regErr !== null) return err(regErr);
  }
  const charErr = ctx.budgets.chargeChars(
    projectExpandedChars({
      tag,
      rawName,
      dimSpec,
      tokens,
      prefixLen: work.prefix.length,
      peripheralNameLen: ctx.peripheralName.length,
      desc: resolved.description,
      includeDescriptions: ctx.includeDescriptions,
    }),
  );
  if (charErr !== null) return err(charErr);

  const itemSizeBits = resolved.explicitSizeBits ?? work.inheritedSizeBits;
  const itemAccess = resolved.explicitAccess ?? work.inheritedAccess;
  const step = dimSpec?.dimIncrement ?? 0n;
  const sourcePeripheral =
    getOwningPeripheralName(itemEl, ctx.caches) ?? ctx.peripheralName;
  for (let idx = 0; idx < count; idx += 1) {
    const token = tokens[idx] ?? String(idx);
    const instanceName =
      dimSpec === null ? rawName : formatSvdDimName(rawName, token);
    const instanceOffset = work.baseOffset + offset + BigInt(idx) * step;
    if (tag === "cluster") {
      const cleanPrefix = instanceName.replace(/[^\w]/gu, "_");
      emitted.push({
        kind: "container",
        children: resolved.clusterChildren,
        baseOffset: instanceOffset,
        prefix: `${work.prefix}${cleanPrefix}_`,
        inheritedSizeBits: itemSizeBits,
        inheritedAccess: itemAccess,
        depth: work.depth + 1,
      });
    } else {
      emitted.push({
        kind: "register",
        value: {
          offset: instanceOffset,
          name: `${work.prefix}${instanceName}`,
          description: resolved.description,
          sizeBits: itemSizeBits,
          access: itemAccess,
          sourcePeripheral,
        },
      });
    }
  }
  return ok(null);
};

/** Iteratively flatten `<register>` and `<cluster>` declarations (with `<dim>` and `derivedFrom`) under the caller's character budget. */
export const expandSvdRegisterTree = (
  rootChildren: readonly Element[],
  ctx: ExpandSvdRegisterTreeContext,
): Result<readonly SvdExpandedRegister[], SvdTreeParseError> => {
  const results: SvdExpandedRegister[] = [];
  const stack: ExpandWorkItem[] = [
    {
      kind: "container",
      children: rootChildren,
      baseOffset: 0n,
      prefix: "",
      inheritedSizeBits: null,
      inheritedAccess: ctx.defaultAccess ?? null,
      depth: 0,
    },
  ];

  while (stack.length > 0) {
    const work = stack.pop()!;
    if (work.kind === "register") {
      results.push(work.value);
      continue;
    }
    if (work.depth > SVD_CLUSTER_DEPTH_LIMIT) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD cluster nesting exceeds maximum depth ${String(SVD_CLUSTER_DEPTH_LIMIT)}.`,
        ),
      );
    }
    const containerErr = ctx.budgets.chargeSteps(1);
    if (containerErr !== null) return err(containerErr);

    const emitted: ExpandWorkItem[] = [];
    for (const itemEl of work.children) {
      const tag = itemEl.localName;
      if (tag !== "register" && tag !== "cluster") continue;
      const { rawName, offset } = readCachedSvdItemIdentity(itemEl, ctx.caches);
      if (rawName === null || offset === null) continue;

      const resolvedRes = resolveTreeTemplate(itemEl, tag, rawName, {
        currentChildren: work.children,
        rootChildren,
        peripheralElements: ctx.peripheralElements,
        budgets: ctx.budgets,
        caches: ctx.caches,
      });
      if (!resolvedRes.ok) return resolvedRes;
      const emitRes = emitTreeItemInstances({
        itemEl,
        tag,
        rawName,
        offset,
        resolved: resolvedRes.value,
        work,
        ctx,
        emitted,
      });
      if (!emitRes.ok) return emitRes;
    }

    for (let idx = emitted.length - 1; idx >= 0; idx -= 1) {
      stack.push(emitted[idx]!);
    }
  }
  return ok(results);
};
