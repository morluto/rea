import type { Budget } from "./budget.js";
import type { AbcCursor } from "./swfAbcCursor.js";
import { ScriptStop } from "./swfScriptExpressions.js";

interface TypeName {
  base: number;
  parameter: number;
  offset: number;
  state?: "visiting" | "done";
}

export const readTypeName = (input: AbcCursor, budget: Budget): TypeName => {
  const offset = input.offset;
  const base = input.uint();
  if (!base || input.uint() !== 1) throw new ScriptStop("malformed", offset);
  const parameter = input.uint();
  if (!budget.tryCharge(32)) throw new ScriptStop("limited", offset);
  return { base, parameter, offset };
};

const vector = "__AS3__.vec.Vector";
export const resolveVectorTypes = (
  types: ReadonlyMap<number, TypeName>,
  names: readonly (string | null)[],
  nonPackageNames: ReadonlySet<number>,
  budget: Budget,
) => {
  const resolved = new Map<number, { text: string; element: number }>();
  for (const id of types.keys()) {
    const chain: number[] = [];
    let next = id;
    for (;;) {
      const row = types.get(next);
      if (!row || row.state === "done") break;
      if (
        row.state === "visiting" ||
        types.has(row.base) ||
        row.base >= names.length ||
        row.parameter >= names.length
      )
        throw new ScriptStop("malformed", row.offset);
      row.state = "visiting";
      chain.push(next);
      next = row.parameter;
    }
    while (chain.length) {
      const index = chain.pop()!;
      const row = types.get(index)!;
      row.state = "done";
      const { base, parameter } = row;
      if (
        names[base] !== vector ||
        nonPackageNames.has(base) ||
        nonPackageNames.has(parameter)
      )
        continue;
      const inner = resolved.get(parameter);
      const value = parameter === 0 ? "*" : (inner?.text ?? names[parameter]);
      if (!value) continue;
      if (!budget.tryCharge(vector.length + 3 + Buffer.byteLength(value)))
        throw new ScriptStop("limited", row.offset);
      resolved.set(index, {
        text: vector + ".<" + value + ">",
        element: inner?.element ?? parameter,
      });
    }
  }
  return resolved;
};
