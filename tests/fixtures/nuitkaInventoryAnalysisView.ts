/**
 * Shared retained-Evidence fixture for Nuitka inventory view projections
 * One inventory_artifact carrier whose normalized result
 * carries complete Nuitka facts over the artifact comparison example's
 * root occurrence, in aggregation order (modules by module_ref, constants
 * by module_ref,index).
 */
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../src/contracts/artifactComparisonExample.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { nuitkaInventorySchema } from "../../src/domain/nuitka/nuitkaFacts.js";
import type { AnalysisViewParent } from "../../src/domain/analysisView/analysisViewParent.js";

type NuitkaPatch = Partial<Parameters<typeof nuitkaInventorySchema.parse>[0]>;

export const nuitkaInventoryCarrier = (patch: NuitkaPatch = {}) => {
  const inventory = artifactInventoryResultSchema.parse(
    ARTIFACT_COMPARISON_EXAMPLE.left.normalized_result,
  );
  // root_format stays the carrier's native classification; retained Nuitka
  // facts are the container supplement, and Nuitka views read them without
  // recomputing graph digests.
  const rootOccurrenceId = inventory.occurrences[0]!.occurrence_id;
  const constantBlob = {
    carrier: "headerless-incbin" as const,
    offset: 256,
    size: 512,
    crc32: 305419896,
    crc_status: "verified" as const,
    protection: "open-source" as const,
    chunk_count: 2,
    chunk_name: "main.bytecode",
    bytecode_chunk: { present: true, size: 128, code_object_count: 3 },
    limitations: [],
  };
  inventory.nuitka = nuitkaInventorySchema.parse({
    format_id: "nuitka",
    scope: "root",
    subject_occurrence_ids: [rootOccurrenceId],
    layout_family: "kax-kay-stream",
    carrier: "appended-tail",
    compile_mode: "onefile",
    nuitka_version: "2.5.1",
    python_version: "3.11.0",
    entry_module: "package.main",
    payload: {
      size: 4096,
      archive_mode: "single-stream",
      checksum_layout: "with-crc32",
    },
    constants_blob: constantBlob,
    standalone: null,
    modules: [
      {
        module_ref: 0,
        owner_occurrence_id: rootOccurrenceId,
        record_index: 0,
        module_name: "package.main",
        source_filename: "package/main.py",
        architecture: "x86_64",
        module_kind: "standalone-entry",
        constant_blob: constantBlob,
        protection: "open-source",
        evidence_source: "constants-chunk",
        limitations: [],
      },
      {
        module_ref: 1,
        owner_occurrence_id: rootOccurrenceId,
        record_index: 1,
        module_name: "helper",
        source_filename: null,
        architecture: null,
        module_kind: "compiled-module",
        constant_blob: null,
        protection: "unknown",
        evidence_source: "constants-chunk",
        limitations: ["helper module constants were not recovered"],
      },
    ],
    constants: [
      {
        module_ref: 0,
        index: 0,
        decoded: "complete",
        source_offset: 0,
        value: {
          value_kind: "text",
          text: "hi",
          text_hex: "6869",
          text_byte_length: 2,
        },
        repeats_previous: false,
        limitations: [],
      },
      {
        module_ref: 1,
        index: 0,
        decoded: "partial",
        source_offset: 8,
        value: {
          value_kind: "container",
          container_kind: "tuple",
          element_count: 2,
        },
        repeats_previous: false,
        limitations: ["tuple elements were not decoded"],
      },
    ],
    unattributed_constant_blobs: [],
    module_listing: {
      status: "complete",
      examined_count: 2,
      limitations: [],
    },
    constant_decoding: {
      status: "partial",
      decoded_count: 1,
      partial_count: 1,
      undecoded_count: 0,
      limitations: ["one constant value was partially decoded"],
    },
    limitations: ["one constant value was partially decoded"],
    unknowns: [],
    ...patch,
  });
  return inventory;
};

export const nuitkaInventoryParent = (
  patch: NuitkaPatch = {},
): AnalysisViewParent => {
  const carrier = ARTIFACT_COMPARISON_EXAMPLE.left;
  return {
    predicateType: carrier.predicate_type,
    evidenceId: carrier.evidence_id,
    operation: "inventory_artifact",
    subject: carrier.subject,
    normalizedResult: nuitkaInventoryCarrier(patch),
    sealedResult: true,
    limitations: [],
  };
};
