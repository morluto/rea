import { requireAuthenticationHeadroom } from "../JsonAuthenticationHeadroom.js";
import { setImmediate } from "node:timers/promises";
import type { z } from "zod";
import type { compareSourceToBundleRequestSchema } from "../../contracts/javascript/applicationWorkflowInputContracts.js";
import {
  historicalSourceGraphCommitmentHolds,
  historicalSourceGraphStructureSchema,
  type HistoricalSourceGraph,
} from "../../domain/referenceSourceGraph.js";
import { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import { cancelledBy, isAborted } from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../../domain/result.js";
import { readJsonFileWithSource } from "../JsonFiles.js";

export type ResolvedSourceToBundleReference = {
  readonly reference: HistoricalSourceGraph;
  readonly reference_source?: {
    readonly kind: "file";
    readonly path: string;
    readonly requested_path: string;
  };
};

export const resolveSourceToBundleReference = async (
  reference: z.output<typeof compareSourceToBundleRequestSchema>["reference"],
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  requestedPath?: string,
): Promise<Result<ResolvedSourceToBundleReference, AnalysisError>> => {
  if (isAborted(signal))
    return err(cancelledBy("compare_source_to_bundle", signal));
  if (!("kind" in reference)) return ok({ reference });
  const read = await readJsonFileWithSource(
    reference.path,
    signal,
    resources,
    "compare_source_to_bundle",
  );
  if (!read.ok) return read;
  await setImmediate();
  if (isAborted(signal))
    return err(cancelledBy("compare_source_to_bundle", signal));
  const headroom = requireAuthenticationHeadroom(read.value.data, {
    operation: "compare_source_to_bundle",
    path: read.value.path,
    description:
      "Insufficient heap headroom to authenticate the historical source graph",
  });
  if (!headroom.ok) return headroom;
  const parsed = historicalSourceGraphStructureSchema.safeParse(
    read.value.data,
  );
  const commitmentHolds =
    parsed.success && historicalSourceGraphCommitmentHolds(parsed.data);
  await setImmediate();
  if (isAborted(signal))
    return err(cancelledBy("compare_source_to_bundle", signal));
  if (!parsed.success)
    return err(
      analysisInputErrorFromIssues(
        "compare_source_to_bundle",
        parsed.error.issues.map((issue) => ({
          ...issue,
          path: ["reference", ...issue.path],
        })),
        { reference: read.value.data },
        { cause: parsed.error },
      ),
    );
  if (!commitmentHolds)
    return err(
      new EvidenceIntegrityError(
        `Historical source graph ${read.value.path} does not match its root_sha256 commitment.`,
        {
          userMessage:
            "The selected historical source graph's entries do not match its root_sha256 commitment.",
        },
      ),
    );
  return ok({
    reference: parsed.data,
    reference_source: {
      kind: "file",
      path: read.value.path,
      requested_path: requestedPath ?? reference.path,
    },
  });
};
