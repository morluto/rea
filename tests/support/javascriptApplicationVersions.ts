import { compareApplicationVersionsEvidence } from "../../src/application/javascript/JavaScriptApplicationWorkflowService.js";
import type { Evidence } from "../../src/domain/evidence.js";

export const compareApplicationVersions = (versions: {
  readonly left: Evidence;
  readonly right: Evidence;
}) => {
  const compared = compareApplicationVersionsEvidence(versions);
  if (!compared.ok) throw compared.error;
  return compared.value.result;
};
