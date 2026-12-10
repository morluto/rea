import { z } from "zod";

import { boundedList } from "../boundedList.js";
import {
  mcubootMetadataSchema,
  type McubootMetadata,
} from "../formatMetadata/firmwareMetadata.js";
import { offset } from "../formatMetadata/primitives.js";

export const MCUBOOT_SUMMARY_SAMPLE_LIMIT = 8;

/**
 * Compact root facts for an MCUboot image's summary view, replacing full TLV,
 * signature, digest, and dependency arrays with exact counts and bounded samples
 * while complete details remain in retained Evidence.
 */
export const mcubootSummaryMetadataSchema = mcubootMetadataSchema
  .omit({
    encryption_tlvs: true,
    digests: true,
    signatures: true,
    dependencies: true,
    tlv_records: true,
    omitted_tlv_records: true,
  })
  .extend({
    kind: z.literal("mcuboot-summary"),
    encryption_tlv_types: z.array(z.string()).max(4),
    digest_count: offset,
    valid_digest_count: offset,
    invalid_digest_count: offset,
    signature_count: offset,
    dependency_count: offset,
    tlv_record_count: offset,
    digests_sample: z
      .array(mcubootMetadataSchema.shape.digests.element)
      .max(MCUBOOT_SUMMARY_SAMPLE_LIMIT),
    omitted_digests: offset,
    signatures_sample: z
      .array(mcubootMetadataSchema.shape.signatures.element)
      .max(MCUBOOT_SUMMARY_SAMPLE_LIMIT),
    omitted_signatures: offset,
    dependencies_sample: z
      .array(mcubootMetadataSchema.shape.dependencies.element)
      .max(MCUBOOT_SUMMARY_SAMPLE_LIMIT),
    omitted_dependencies: offset,
  });

/** Project compact MCUboot root metadata for summary views. */
export const summarizeMcuboot = (
  metadata: McubootMetadata,
): z.infer<typeof mcubootSummaryMetadataSchema> => {
  const {
    encryption_tlvs,
    digests,
    signatures,
    dependencies,
    tlv_records,
    omitted_tlv_records,
    ...rest
  } = metadata;
  let validDigests = 0;
  let invalidDigests = 0;
  for (const d of digests) {
    if (d.status === "valid") validDigests += 1;
    else if (d.status === "invalid") invalidDigests += 1;
  }
  const digestWindow = boundedList(digests, MCUBOOT_SUMMARY_SAMPLE_LIMIT);
  const signatureWindow = boundedList(signatures, MCUBOOT_SUMMARY_SAMPLE_LIMIT);
  const dependencyWindow = boundedList(
    dependencies,
    MCUBOOT_SUMMARY_SAMPLE_LIMIT,
  );
  return {
    ...rest,
    kind: "mcuboot-summary",
    encryption_tlv_types: [...new Set(encryption_tlvs)],
    digest_count: digests.length,
    valid_digest_count: validDigests,
    invalid_digest_count: invalidDigests,
    signature_count: signatures.length,
    dependency_count: dependencies.length,
    tlv_record_count: tlv_records.length + omitted_tlv_records,
    digests_sample: [...digestWindow.items],
    omitted_digests: digestWindow.omitted,
    signatures_sample: [...signatureWindow.items],
    omitted_signatures: signatureWindow.omitted,
    dependencies_sample: [...dependencyWindow.items],
    omitted_dependencies: dependencyWindow.omitted,
  };
};
