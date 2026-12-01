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

/** Historical facts plus the file-origin metadata supplied by the reader, if any. */
export type ResolvedSourceToBundleReference = {
  readonly reference: HistoricalSourceGraph;
  readonly reference_source?: {
    readonly kind: "file";
    readonly path: string;
    readonly requested_path: string;
  };
};

/** Resolve one caller-selected historical graph using the shared bounded regular-file reader. No file cache. */
export const resolveSourceToBundleReference = async (
  reference: z.output<typeof compareSourceToBundleRequestSchema>["reference"],
  signal?: AbortSignal,
  resources?: ArtifactResourceScope,
  /** The file path as the caller spelled it, when an adapter resolved it. */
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
  // Dispatch aborts queued while synchronous validation and commitment hashing ran.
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
  // A well-formed graph whose entries no longer match its root commitment
  // was changed after it was recorded: an integrity failure of the selected
  // file, like a snapshot whose binding does not match, not a request error.
  if (!commitmentHolds)
    return err(
      new EvidenceIntegrityError(
        `Historical source graph ${read.value.path} does not match its root_sha256 commitment.`,
        {
          userMessage:
            "The selected historical source graph's entries do not match its root_sha256 commitment, so it was changed after it was recorded.",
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
