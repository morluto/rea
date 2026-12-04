import type { ToolContract } from "./toolContractTypes.js";
import { evidenceSchema } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";

// Hosts forward every advertised input schema to the model on each turn. A
// canonical example that embeds complete producer Evidence repeats a prior
// result's bytes in that context while showing nothing about argument choice
// that the schema and descriptions do not already state; agents pass Evidence
// they received rather than composing it.

/** The Evidence identifier of a complete Evidence record, or undefined. */
const evidenceRecordId = (value: {
  readonly [key: string]: JsonValue;
}): string | undefined =>
  typeof value.evidence_id === "string" &&
  Object.hasOwn(value, "normalized_result") &&
  evidenceSchema.safeParse(value).success
    ? value.evidence_id
    : undefined;

/** Replace each embedded complete Evidence record with its exact retained reference. */
const referenceEmbeddedEvidence = (value: JsonValue) => {
  let embedsEvidence = false;
  const visit = (child: JsonValue): JsonValue => {
    if (Array.isArray(child)) return child.map(visit);
    if (child === null || typeof child !== "object") return child;
    const evidenceId = evidenceRecordId(child);
    if (evidenceId !== undefined) {
      embedsEvidence = true;
      return { kind: "retained-evidence", evidence_id: evidenceId };
    }
    return Object.fromEntries(
      Object.entries(child).map(([key, entry]) => [key, visit(entry)]),
    );
  };
  const projected = visit(value);
  return { value: projected, embedsEvidence };
};

/**
 * Examples advertised in a tool's input schema. Embedded complete Evidence is
 * shown as its exact same-session retained reference when the canonical input
 * schema accepts that form; an example that can only carry inline Evidence
 * stays in the canonical contract and its executable tests but leaves the
 * advertisement. Every advertised example is a distinct valid canonical input.
 */
export const advertisedInputExamples = (
  contract: Pick<ToolContract, "inputSchema" | "examples">,
): readonly JsonValue[] => {
  const advertised = new Map<string, JsonValue>();
  for (const { input } of contract.examples) {
    const projection = referenceEmbeddedEvidence(input);
    if (
      projection.embedsEvidence &&
      !contract.inputSchema.safeParse(projection.value).success
    )
      continue;
    advertised.set(JSON.stringify(projection.value), projection.value);
  }
  return [...advertised.values()];
};
