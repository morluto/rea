import type { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { compositeKey } from "../unicodeCodePointOrder.js";
import { findRootClusterInPeriphSteps } from "./firmwareSvdAddressMap.js";
import type { SvdClusterTemplate } from "./firmwareSvdBitfields.js";
import {
  chargeSvdChars,
  type SvdCharBudget,
} from "./firmwareSvdBitfieldsResolve.js";

export interface ClusterNode {
  readonly pName: string;
  readonly enclosingPath: readonly string[];
  readonly svdPath: string;
  readonly key: string;
  readonly tpl: SvdClusterTemplate;
  readonly children: Map<string, ClusterNode>;
}

export interface ClusterIndex {
  readonly byPeriph: Map<string, Map<string, ClusterNode>>;
  readonly firstOwner: Map<string, string | null>;
  readonly nextOwner: Map<string, string | null>;
  readonly rootCache: Map<string, ClusterNode | null>;
  readonly baseTargetCache: Map<string, ClusterNode | null>;
  readonly childCache: Map<string, ClusterNode | null>;
}

export const makeClusterNode = (
  pName: string,
  enclosingPath: readonly string[],
  tpl: SvdClusterTemplate,
): ClusterNode => {
  const firstPath = [...enclosingPath, tpl.dim.nameAt(0)];
  return {
    pName,
    enclosingPath,
    svdPath: firstPath.join("."),
    key: compositeKey([pName, ...firstPath]),
    tpl,
    children: new Map(),
  };
};

type LookupFrame =
  | {
      readonly kind: "base";
      readonly node: ClusterNode;
      readonly candidates: ReadonlyArray<readonly [string, readonly string[]]>;
      candIdx: number;
      started: boolean;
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

const makeBaseLookupFrame = (origin: ClusterNode): LookupFrame => {
  const ref = origin.tpl.derivedFrom ?? "";
  const parts = ref.split(".");
  const candidates: Array<readonly [string, readonly string[]]> = [];
  if (origin.enclosingPath.length > 0) {
    candidates.push([origin.pName, [...origin.enclosingPath, ...parts]]);
  }
  candidates.push([origin.pName, parts]);
  if (parts.length > 1) candidates.push([parts[0]!, parts.slice(1)]);
  return { kind: "base", node: origin, candidates, candIdx: 0, started: false };
};

const makeChildLookupFrame = (
  parent: ClusterNode,
  seg: string,
): LookupFrame => ({
  kind: "child",
  parent,
  seg,
  cKey: compositeKey(["__child__", parent.key, seg]),
  stage: "enter",
});

const stepBaseLookupFrame = (
  st: LookupDriverState,
  top: Extract<LookupFrame, { readonly kind: "base" }>,
): ParseFailureError<"limit"> | null => {
  const { index, stack, active } = st;
  const bKey = top.node.key;
  if (!top.started) {
    const ref = top.node.tpl.derivedFrom;
    if (ref === null || top.candidates.length === 0) {
      st.lastResult = null;
      stack.pop();
      return null;
    }
    if (index.baseTargetCache.has(bKey)) {
      st.lastResult = index.baseTargetCache.get(bKey) ?? null;
      stack.pop();
      return null;
    }
    if (active.has(bKey)) {
      st.hitCycle = true;
      st.lastResult = null;
      stack.pop();
      return null;
    }
    const lim = chargeSvdChars(st.budget, ref.length + 8);
    if (lim !== null) return lim;
    active.add(bKey);
    top.started = true;
    const [pName, segs] = top.candidates[0]!;
    top.candIdx = 1;
    stack.push({ kind: "path", pName, segs, segIdx: 0 });
    return null;
  }
  if (st.lastResult !== null && st.lastResult.tpl !== top.node.tpl) {
    active.delete(bKey);
    if (!st.hitCycle) index.baseTargetCache.set(bKey, st.lastResult);
    stack.pop();
    return null;
  }
  if (top.candIdx >= top.candidates.length) {
    active.delete(bKey);
    if (!st.hitCycle) index.baseTargetCache.set(bKey, null);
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
  if (top.stage === "enter") {
    if (index.childCache.has(top.cKey)) {
      st.lastResult = index.childCache.get(top.cKey) ?? null;
      stack.pop();
      return null;
    }
    const own = top.parent.children.get(top.seg);
    if (own !== undefined) {
      index.childCache.set(top.cKey, own);
      st.lastResult = own;
      stack.pop();
      return null;
    }
    if (top.parent.tpl.derivedFrom === null) {
      index.childCache.set(top.cKey, null);
      st.lastResult = null;
      stack.pop();
      return null;
    }
    if (active.has(top.cKey)) {
      st.hitCycle = true;
      st.lastResult = null;
      stack.pop();
      return null;
    }
    const lim = chargeSvdChars(st.budget, top.seg.length + 8);
    if (lim !== null) return lim;
    active.add(top.cKey);
    top.stage = "afterBase";
    stack.push(makeBaseLookupFrame(top.parent));
    return null;
  }
  if (top.stage === "afterBase") {
    if (st.lastResult === null) {
      active.delete(top.cKey);
      if (!st.hitCycle) index.childCache.set(top.cKey, null);
      stack.pop();
      return null;
    }
    top.stage = "afterInherited";
    stack.push(makeChildLookupFrame(st.lastResult, top.seg));
    return null;
  }
  active.delete(top.cKey);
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
  if (index.baseTargetCache.has(origin.key)) {
    return ok(index.baseTargetCache.get(origin.key) ?? null);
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
