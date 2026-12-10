import type { ArtifactResourceScope } from "../../resources/index.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";
import type { Evidence } from "../../domain/evidence.js";
import { readEvidence } from "../../domain/evidenceValidation.js";
import { err, type Result } from "../../domain/result.js";
import {
  admitArtifactFamilyMembers,
  selectedArtifactFamilyBudgets,
  type ArtifactFamilyBudgets,
} from "../../domain/artifactFamilyClusteringLimits.js";
import { readJsonFile } from "../JsonFiles.js";
import {
  artifactFamilyClusteringExecution,
  resolveArtifactFamilyClusteringSources,
} from "./ArtifactFamilyClusteringEvidence.js";

/** Read caller-selected Evidence files and use the same clustering workflow as MCP. */
export const clusterArtifactEvidenceCommand = async (input: {
  readonly memberPaths: readonly string[];
  readonly sharedMemberMinimum?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly budgets?: Partial<ArtifactFamilyBudgets>;
  readonly signal?: AbortSignal;
  readonly resources?: ArtifactResourceScope;
}): Promise<Result<InvestigationWorkflowExecution, AnalysisError>> => {
  try {
    admitArtifactFamilyMembers(
      input.memberPaths.length,
      selectedArtifactFamilyBudgets(input.budgets),
    );
    const members: { readonly label: string; readonly evidence: Evidence }[] =
      [];
    for (const [index, path] of input.memberPaths.entries()) {
      const document = await readJsonFile(
        path,
        input.signal,
        input.resources,
        "cluster_artifacts",
      );
      if (!document.ok) return document;
      const evidence = readEvidence(document.value);
      if (!evidence.ok)
        return err(
          evidence.error.retainDiagnostics({
            input_path: ["members", index, "evidence"],
            member_path: path,
          }),
        );
      members.push({ label: path, evidence: evidence.value });
    }
    const sources = await resolveArtifactFamilyClusteringSources(
      {
        members,
        ...input.budgets,
        ...(input.sharedMemberMinimum === undefined
          ? {}
          : { shared_member_minimum: input.sharedMemberMinimum }),
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      undefined,
      input.signal,
    );
    return sources.ok
      ? artifactFamilyClusteringExecution(sources.value)
      : sources;
  } catch (cause) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};
