import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { findRootClusterInPeriphSteps } from "./firmwareSvdAddressMap.js";
import type {
  SvdClusterTemplate,
  SvdScopeTemplate,
} from "./firmwareSvdBitfieldTypes.js";
import {
  chargeSvdChars,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";

export interface ClusterNode {
  readonly id: number;
  readonly pName: string;
  readonly parent: ClusterNode | null;
  readonly name0: string;
  readonly tpl: SvdClusterTemplate;
  readonly children: Map<string, ClusterNode>;
  readonly childNodes: ClusterNode[];
}

export interface ClusterIndex {
  readonly byPeriph: Map<string, Map<string, ClusterNode>>;
  readonly rootNodesByScope: Map<SvdScopeTemplate, readonly ClusterNode[]>;
  readonly firstOwner: Map<string, string | null>;
  readonly nextOwner: Map<string, string | null>;
  readonly rootCache: Map<string, ClusterNode | null>;
  readonly baseTargetCache: Map<number, ClusterNode | null>;
  readonly childCache: Map<string, ClusterNode | null>;
}

export const makeClusterNode = (
  id: number,
  pName: string,
  parent: ClusterNode | null,
  tpl: SvdClusterTemplate,
): ClusterNode => ({
  id,
  pName,
  parent,
  name0: tpl.dim.nameAt(0),
  tpl,
  children: new Map(),
  childNodes: [],
});

export const formatClusterUnresolved = (
  node: ClusterNode,
  ref: string | null,
  budget: SvdCharBudget,
): Result<string, ParseFailureError<"limit">> => {
  const revSegs: string[] = [];
  for (let cur: ClusterNode | null = node; cur !== null; cur = cur.parent) {
    const lim = chargeSvdChars(budget, cur.name0.length + 2);
    if (lim !== null) return err(lim);
    revSegs.push(cur.name0);
  }
  revSegs.reverse();
  const svdPath = revSegs.join(".");
  const targetRef = ref ?? svdPath;
  const lim = chargeSvdChars(budget, node.pName.length + targetRef.length + 4);
  if (lim !== null) return err(lim);
  return ok(`${node.pName}.${svdPath}->${targetRef}`);
};

type LookupFrame =
  | {
      readonly kind: "base";
      readonly node: ClusterNode;
      candidates: ReadonlyArray<readonly [string, readonly string[]]> | null;
      candIdx: number;
    }
  | {
      readonly kind: "path";
      readonly pName: string;
      readonly segs: readonly string[];
      segIdx: number;
    }
  | {
      readonly kind: "child";
      readonly parent: ClusterNode;
      readonly seg: string;
      readonly cKey: string;
      stage: "enter" | "afterBase" | "afterInherited";
    };

interface LookupDriverState {
  readonly index: ClusterIndex;
  readonly budget: SvdCharBudget;
  readonly stack: LookupFrame[];
  readonly active: Set<string>;
  hitCycle: boolean;
  lastResult: ClusterNode | null;
}

const buildBaseLookupCandidates = (
  origin: ClusterNode,
  ref: string,
  budget: SvdCharBudget,
): Result<
  ReadonlyArray<readonly [string, readonly string[]]>,
  ParseFailureError<"limit">
> => {
  const refLim = chargeSvdChars(budget, ref.length + 8);
  if (refLim !== null) return err(refLim);
  const parts = ref.split(".");
  const candidates: Array<readonly [string, readonly string[]]> = [];
  if (origin.parent !== null) {
    const revAncestors: string[] = [];
    for (
      let cur: ClusterNode | null = origin.parent;
      cur !== null;
      cur = cur.parent
    ) {
      const lim = chargeSvdChars(budget, cur.name0.length + 2);
      if (lim !== null) return err(lim);
      revAncestors.push(cur.name0);
    }
    revAncestors.reverse();
    revAncestors.push(...parts);
    candidates.push([origin.pName, revAncestors]);
  }
  candidates.push([origin.pName, parts]);
  if (parts.length > 1) candidates.push([parts[0]!, parts.slice(1)]);
  return ok(candidates);
};

const makeBaseLookupFrame = (origin: ClusterNode): LookupFrame => ({
  kind: "base",
  node: origin,
  candidates: null,
  candIdx: 0,
});

const makeChildLookupFrame = (
  parent: ClusterNode,
  seg: string,
): LookupFrame => ({
  kind: "child",
  parent,
  seg,
  cKey: compositeKey([String(parent.id), seg]),
  stage: "enter",
});

const stepBaseLookupFrame = (
  st: LookupDriverState,
  top: Extract<LookupFrame, { readonly kind: "base" }>,
): ParseFailureError<"limit"> | null => {
  const { index, stack, active } = st;
  const bId = top.node.id;
  const aKey = `b:${String(bId)}`;
  if (top.candidates === null) {
    const ref = top.node.tpl.derivedFrom;
    if (ref === null) {
      st.lastResult = null;
      stack.pop();
      return null;
    }
    if (index.baseTargetCache.has(bId)) {
      st.lastResult = index.baseTargetCache.get(bId) ?? null;
      stack.pop();
      return null;
    }
    if (active.has(aKey)) {
      st.hitCycle = true;
      st.lastResult = null;
      stack.pop();
      return null;
    }
    const candRes = buildBaseLookupCandidates(top.node, ref, st.budget);
    if (!candRes.ok) return candRes.error;
    top.candidates = candRes.value;
    active.add(aKey);
    const [pName, segs] = top.candidates[0]!;
    top.candIdx = 1;
    stack.push({ kind: "path", pName, segs, segIdx: 0 });
    return null;
  }
  if (st.lastResult !== null && st.lastResult.tpl !== top.node.tpl) {
    active.delete(aKey);
    if (!st.hitCycle) index.baseTargetCache.set(bId, st.lastResult);
    stack.pop();
    return null;
  }
  if (top.candIdx >= top.candidates.length) {
    active.delete(aKey);
    if (!st.hitCycle) index.baseTargetCache.set(bId, null);
    st.lastResult = null;
    stack.pop();
    return null;
  }
  const [pName, segs] = top.candidates[top.candIdx]!;
  top.candIdx += 1;
  stack.push({ kind: "path", pName, segs, segIdx: 0 });
  return null;
};

const stepChildLookupFrame = (
  st: LookupDriverState,
  top: Extract<LookupFrame, { readonly kind: "child" }>,
): ParseFailureError<"limit"> | null => {
  const { index, stack, active } = st;
  const aKey = `c:${top.cKey}`;
  if (top.stage === "enter") {
    if (index.childCache.has(top.cKey)) {
      st.lastResult = index.childCache.get(top.cKey) ?? null;
      stack.pop();
      return null;
    }
    const own = top.parent.children.get(top.seg);
    if (own !== undefined) {
      const lim = chargeSvdChars(st.budget, top.cKey.length + 4);
      if (lim !== null) return lim;
      index.childCache.set(top.cKey, own);
      st.lastResult = own;
      stack.pop();
      return null;
    }
    if (top.parent.tpl.derivedFrom === null) {
      const lim = chargeSvdChars(st.budget, top.cKey.length + 4);
      if (lim !== null) return lim;
      index.childCache.set(top.cKey, null);
      st.lastResult = null;
      stack.pop();
      return null;
    }
    if (active.has(aKey)) {
      st.hitCycle = true;
      st.lastResult = null;
      stack.pop();
      return null;
    }
    const lim = chargeSvdChars(st.budget, top.cKey.length + 8);
    if (lim !== null) return lim;
    active.add(aKey);
    top.stage = "afterBase";
    stack.push(makeBaseLookupFrame(top.parent));
    return null;
  }
  if (top.stage === "afterBase") {
    if (st.lastResult === null) {
      active.delete(aKey);
      if (!st.hitCycle) index.childCache.set(top.cKey, null);
      stack.pop();
      return null;
    }
    top.stage = "afterInherited";
    stack.push(makeChildLookupFrame(st.lastResult, top.seg));
    return null;
  }
  active.delete(aKey);
  if (!st.hitCycle) index.childCache.set(top.cKey, st.lastResult);
  stack.pop();
  return null;
};

export function* lookupDerivedClusterTargetSteps(
  index: ClusterIndex,
  origin: ClusterNode,
  budget: SvdCharBudget,
): Generator<
  "step",
  Result<ClusterNode | null, ParseFailureError<"limit">>,
  void
> {
  if (origin.tpl.derivedFrom === null) return ok(null);
  if (index.baseTargetCache.has(origin.id)) {
    return ok(index.baseTargetCache.get(origin.id) ?? null);
  }
  const st: LookupDriverState = {
    index,
    budget,
    stack: [makeBaseLookupFrame(origin)],
    active: new Set(),
    hitCycle: false,
    lastResult: null,
  };
  let steps = 0;
  while (st.stack.length > 0) {
    if ((++steps & 0x1ff) === 0) yield "step";
    const top = st.stack[st.stack.length - 1]!;
    if (top.kind === "base") {
      const lim = stepBaseLookupFrame(st, top);
      if (lim !== null) return err(lim);
      continue;
    }
    if (top.kind === "child") {
      const lim = stepChildLookupFrame(st, top);
      if (lim !== null) return err(lim);
      continue;
    }
    if (top.segIdx === 0) {
      if (top.segs.length === 0) {
        st.lastResult = null;
        st.stack.pop();
        continue;
      }
      const rootRes = yield* findRootClusterInPeriphSteps(
        index,
        top.pName,
        top.segs[0]!,
        budget,
      );
      if (!rootRes.ok) return rootRes;
      if (rootRes.value === null || top.segs.length === 1) {
        st.lastResult = rootRes.value;
        st.stack.pop();
      } else {
        top.segIdx = 1;
        st.stack.push(makeChildLookupFrame(rootRes.value, top.segs[1]!));
      }
      continue;
    }
    if (st.lastResult === null || top.segIdx + 1 >= top.segs.length) {
      st.stack.pop();
    } else {
      top.segIdx += 1;
      st.stack.push(makeChildLookupFrame(st.lastResult, top.segs[top.segIdx]!));
    }
  }
  return ok(st.lastResult);
}
