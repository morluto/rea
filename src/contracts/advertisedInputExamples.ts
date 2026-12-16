import type { ToolContract } from "./toolContractTypes.js";
import { evidenceSchema } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";

const evidenceRecordId = (value: {
  readonly [key: string]: JsonValue;
}): string | undefined =>
  typeof value.evidence_id === "string" &&
  Object.hasOwn(value, "normalized_result") &&
  evidenceSchema.safeParse(value).success
    ? value.evidence_id
    : undefined;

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
