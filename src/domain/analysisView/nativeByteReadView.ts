import { z } from "zod";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { digestSchema } from "../digests.js";
import { jsonValueSchema } from "../jsonValue.js";
import { nativeByteReadSchema } from "../native/nativeByteRead.js";
import { ok } from "../result.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

/** Leading returned bytes shown inline in a `read_bytes` summary. */
export const NATIVE_BYTE_READ_PREVIEW_BYTES = 128;

/** Bounded summary of one memory read; complete bytes stay in the retained parent. */
export const nativeByteReadSummarySchema = z.strictObject({
  address: z.string(),
  requested_bytes: nativeByteReadSchema.shape.requested_bytes,
  returned_bytes: nativeByteReadSchema.shape.returned_bytes,
  complete: z.boolean(),
  bytes_sha256: digestSchema,
  preview_bytes: z.number().int().nonnegative(),
  preview_hex: z.string().regex(/^(?:[a-f0-9]{2})*$/u),
});

const readNativeBytes = createAnalysisViewResultReader(nativeByteReadSchema);

/** Summarize retained `read_bytes` Evidence without rereading provider memory. */
export const projectNativeByteReadView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<SummaryAnalysisView>(admitted, "summary");
  if (view === undefined)
    return invalidAnalysisView("Native byte reads support the summary view.");
  const parsed = readNativeBytes(parent);
  if (!parsed.ok) return parsed;
  const byteRead = parsed.value;
  const previewBytes = Math.min(
    byteRead.returned_bytes,
    NATIVE_BYTE_READ_PREVIEW_BYTES,
  );
  return ok({
    parent_evidence_id: parent.evidenceId,
    parent_operation: "read_bytes" as const,
    parent_digest: parent.evidenceId.slice(3),
    artifact: parent.artifact ?? null,
    source_provider: parent.provider ?? null,
    source_analysis_profile_digest: parent.analysisProfile?.digest ?? null,
    source_parameters: jsonValueSchema.parse(parent.parameters ?? null),
    limitations: boundedViewLimitations(parent),
    unknowns:
      parent.artifact == null
        ? ["No artifact identity was bound to the source Evidence."]
        : [],
    kind: "summary" as const,
    view,
    summary: {
      address: byteRead.address,
      requested_bytes: byteRead.requested_bytes,
      returned_bytes: byteRead.returned_bytes,
      complete: byteRead.complete,
      bytes_sha256: sha256Hex(byteRead.bytes_hex, "hex"),
      preview_bytes: previewBytes,
      preview_hex: byteRead.bytes_hex.slice(0, previewBytes * 2),
    },
    coverage: completeWithinViewCoverage(byteRead.returned_bytes),
  });
};
