import { unknownTarget } from "../targetIdentity.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
} from "../evidence.js";
import type {
  GpuCodeObjects,
  GpuCodeObjectsInput,
  GpuCodeObjectsPartial,
} from "./gpuCodeObjects.js";

import { gpuCodeObjectsBudgetFields } from "./gpuCodeObjectsBudgets.js";

const budgetKeys = Object.keys(
  gpuCodeObjectsBudgetFields,
) as (keyof typeof gpuCodeObjectsBudgetFields)[];

const gpuParameters = (parameters: GpuCodeObjectsInput) => {
  const selected: GpuCodeObjectsInput = {
    path: parameters.path,
    analysis: parameters.analysis,
    ...(parameters.object_ids === undefined
      ? {}
      : { object_ids: parameters.object_ids }),
    ...(parameters.targets === undefined
      ? {}
      : { targets: parameters.targets }),
    ...(parameters.expected_sha256 === undefined
      ? {}
      : { expected_sha256: parameters.expected_sha256 }),
  };
  for (const key of budgetKeys) {
    const value = parameters[key];
    if (value !== undefined) selected[key] = value;
  }
  return selected;
};

/** One Evidence interpretation for success and observations retained by file finalization failures. */
export const createGpuCodeObjectsEvidence = (
  report: GpuCodeObjects,
  provider: EvidenceProvider,
  parameters: GpuCodeObjectsInput,
): Evidence =>
  createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "file",
    },
    provider,
    {
      operation: "inspect_gpu_code_objects",
      parameters: gpuParameters(parameters),
      result: report,
      confidence: "observed",
      locations: [{ kind: "artifact-path", path: report.artifact.path }],
      limitations: report.limitations,
    },
  );

export const createGpuCodeObjectsPartialEvidence = (
  report: GpuCodeObjectsPartial,
  provider: EvidenceProvider,
  parameters: GpuCodeObjectsInput,
): Evidence =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "inspect_gpu_code_objects",
    parameters: gpuParameters(parameters),
    result: report,
    confidence: "observed",

    locations: [{ kind: "artifact-path", path: report.artifact.path }],
    limitations: [
      "The interrupted inspection did not complete final file identity verification; root digest and completeness are unknown.",
      ...report.limitations,
    ],
  });
