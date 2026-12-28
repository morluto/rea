import { z } from "zod";

export const evidenceBundleExportReceiptSchema = z.object({
  path: z.string(),
  bytes: z.int().min(0),
  records: z.int().min(0),
  unknowns: z.int().min(0),
});
export type EvidenceBundleExportReceipt = z.infer<
  typeof evidenceBundleExportReceiptSchema
>;

export const investigationStatisticsSchema = z.object({
  evidence_records: z.int().min(0),
  unknown_revisions: z.int().min(0),
  unknown_heads: z.int().min(0),
  retained_representation_bytes: z.int().min(0),
  maximum_representation_bytes: z.int().min(0),
  persistence: z.literal("memory"),
});
export type InvestigationStatistics = z.infer<
  typeof investigationStatisticsSchema
>;

export const resetInvestigationReceiptSchema = z.object({
  cleared_evidence_records: z.int().min(0),
  cleared_unknown_revisions: z.int().min(0),
  cleared_unknown_heads: z.int().min(0),
  retained_target: z.boolean(),
  saved_bundle: evidenceBundleExportReceiptSchema.optional(),
});
export type ResetInvestigationReceipt = {
  readonly cleared_evidence_records: number;
  readonly cleared_unknown_revisions: number;
  readonly cleared_unknown_heads: number;
  readonly retained_target: boolean;
  readonly saved_bundle?: EvidenceBundleExportReceipt;
};
