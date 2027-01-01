import { EXTRACT_ARTIFACT_OPERATION } from "../../src/domain/analysisView/artifactExtractionView.js";
import { createEvidence } from "../../src/domain/evidence.js";

const digest = (digit: string) => digit.repeat(64);

export const artifactExtractionEvidence = (
  paths: readonly string[],
  created: unknown = true,
) => {
  const root_sha256 = digest("a");
  const artifacts = paths.map((relative_path) => ({
    artifact_id: `art_${digest("b")}`,
    relative_path,
    sha256: digest("c"),
    bytes_written: 9,
    created,
  }));
  return createEvidence(
    { path: "/tmp/entries.zip", sha256: root_sha256, format: "zip" },
    { id: "rea-artifacts", name: "Artifacts", version: "1" },
    {
      operation: EXTRACT_ARTIFACT_OPERATION,
      parameters: {},
      result: {
        manifest: {
          manifest_id: `agm_${digest("d")}`,
          root_artifact_id: `art_${root_sha256}`,
          root_sha256,
          root_format: "zip",
          graph_sha256: digest("e"),
          node_count: 2,
          occurrence_count: paths.length + 1,
          edge_count: paths.length,
        },
        extraction_manifest: {
          extraction_id: `aex_${digest("f")}`,
          source_manifest_id: `agm_${digest("d")}`,
          selected_occurrence_ids: paths.map(() => `occ_${digest("1")}`),
          files_sha256: digest("2"),
          output_root_alias: "$OUTPUT_ROOT",
        },
        output_root: "/tmp/out",
        artifacts,
        containment_verified: true,
        cleanup: {
          attempted: true,
          verified: false,
          residual_paths: ["left/a.txt", "left/b.txt"],
        },
        coverage: { scope: "container-entries", status: "complete" },
        provenance: [],
        integrity_contradictions: [],
        limitations: [],
      },
    },
  );
};
