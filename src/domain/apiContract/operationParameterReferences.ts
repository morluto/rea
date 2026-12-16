import { asRecord } from "../../kernel/isRecord.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { ok, type Result } from "../result.js";
import type {
  ApiContractOperation,
  ApiContractParameterReference,
} from "./apiContract.js";
import {
  recordedReference,
  referenceTarget,
  type ContractFactBudget,
} from "./apiContractReferences.js";

/** Only a reference's destination supplies the declared name and location. */
function* resolveParameter(
  object: Record<string, unknown>,
  root: Record<string, unknown>,
  modern: boolean,
  budget: ContractFactBudget,
): Generator<
  void,
  Result<
    Pick<
      ApiContractParameterReference,
      "state" | "reason" | "target_pointer" | "name" | "in"
    >,
    AnalysisError
  >
> {
  if (typeof object.$ref !== "string")
    return ok({ state: "malformed", reason: "invalid-target" });
  const seen = new Set([object]);
  let current = object;
  for (;;) {
    const hop = referenceTarget(current.$ref, root, seen, budget);
    if (!hop.ok) return hop;
    if ("reason" in hop.value)
      return ok({ state: "unresolved", reason: hop.value.reason });
    current = hop.value.item;
    if (!Object.hasOwn(current, "$ref")) {
      const { name, in: location } = current;
      if (
        typeof name !== "string" ||
        !(
          location === "query" ||
          location === "path" ||
          location === "header" ||
          location === "cookie" ||
          (modern && location === "querystring")
        )
      )
        return ok({ state: "unresolved", reason: "invalid-target" });
      const admitted = budget.reserve(
        12 * (name.length + hop.value.pointer.length),
      );
      if (!admitted.ok) return admitted;
      return ok({
        state: "resolved",
        name,
        in: location,
        target_pointer: hop.value.pointer,
      });
    }
    if (seen.size % 128 === 0) yield;
  }
}

/** Indices into the inventory's retained rows for one referenced operation declaration. */
export interface ParameterReferenceRange {
  readonly start: number;
  readonly end: number;
}

interface ParameterInventory extends ContractFactBudget {
  readonly root: Record<string, unknown>;
  readonly modern: boolean;
  readonly parameterReferences: ApiContractParameterReference[];
  diagnostic(
    code: "invalid-operation-parameters",
    pointer: string,
    message: string,
  ): Result<void, AnalysisError>;
}

const reserveParameterBinding = (
  inventory: ContractFactBudget,
  operation: ApiContractOperation,
  referenceTextLength: number,
) =>
  inventory.reserve(
    1536 +
      12 *
        (operation.path.length + operation.method.length + referenceTextLength),
  );

/** Source diagnostics are shared. Reference rows belong to each distinct endpoint. */
function* bindSharedReferences(
  operation: ApiContractOperation,
  range: ParameterReferenceRange,
  inventory: ParameterInventory,
): Generator<void, Result<void, AnalysisError>> {
  const rows = inventory.parameterReferences;
  for (let index = range.start; index < range.end; index++) {
    if ((index - range.start) % 128 === 0) yield;
    const row = rows[index]!;
    const admitted = reserveParameterBinding(
      inventory,
      operation,
      row.source_pointer.length +
        (row.reference?.length ?? 0) +
        (row.target_pointer?.length ?? 0) +
        (row.name?.length ?? 0),
    );
    if (!admitted.ok) return admitted;
    rows.push({
      ...row,
      operation_id: operation.operation_id,
      path: operation.path,
      method: operation.method,
    });
  }
  return ok(undefined);
}

/** Inspect the operation's own parameters array without enumerating inline parameters. */
export function* collectParameterReferences(
  value: unknown,
  operation: ApiContractOperation,
  inventory: ParameterInventory,
  sharedRanges: Map<string, ParameterReferenceRange> | undefined,
): Generator<void, Result<void, AnalysisError>> {
  const pointer = `${operation.source_pointer}/parameters`;
  if (!Array.isArray(value))
    return inventory.diagnostic(
      "invalid-operation-parameters",
      pointer,
      "Operation parameters must be an array; its references could not be inventoried.",
    );
  const cached = sharedRanges?.get(operation.source_pointer);
  if (cached !== undefined)
    return yield* bindSharedReferences(operation, cached, inventory);
  const rows = inventory.parameterReferences;
  const start = rows.length;
  for (let index = 0; index < value.length; index++) {
    if (index % 128 === 0) yield;
    const parameter = asRecord(value[index]);
    if (parameter === undefined) {
      const diagnosed = inventory.diagnostic(
        "invalid-operation-parameters",
        `${pointer}/${index}`,
        "An operation parameters entry must be a Parameter or Reference Object.",
      );
      if (!diagnosed.ok) return diagnosed;
      continue;
    }
    if (!Object.hasOwn(parameter, "$ref")) continue;
    const reference = parameter.$ref;
    const admitted = reserveParameterBinding(
      inventory,
      operation,
      pointer.length + (typeof reference === "string" ? reference.length : 0),
    );
    if (!admitted.ok) return admitted;
    const resolved = yield* resolveParameter(
      parameter,
      inventory.root,
      inventory.modern,
      inventory,
    );
    if (!resolved.ok) return resolved;
    rows.push({
      operation_id: operation.operation_id,
      path: operation.path,
      method: operation.method,
      source_pointer: `${pointer}/${index}/$ref`,
      ...recordedReference(reference),
      ...resolved.value,
    });
  }
  if (sharedRanges !== undefined)
    sharedRanges.set(operation.source_pointer, { start, end: rows.length });
  return ok(undefined);
}
