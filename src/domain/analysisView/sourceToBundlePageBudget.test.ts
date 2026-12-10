import { expect, it } from "vitest";
import type { SourceToBundleComparisonResult } from "../javascript/sourceToBundleComparisonSchemas.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each(["mappings", "candidates"] as const)(
  "continues large source-to-bundle %s pages in retained order",
  (collection) => {
    const sha256 = "a".repeat(64);
    const digest = (n: number) => n.toString(16).padStart(64, "0");
    const nodes = Array.from({ length: 40 }, (_, n) => `jag_node_${digest(n)}`);
    const detail = "src/" + "long-name/".repeat(3000) + "index.js";
    const candidate = (current_node_id: string) => ({
      current_node_id,
      current_node_kind: "javascript-module" as const,
      score: 50,
      confidence: "high" as const,
      signals: [
        {
          kind: "source-map-original-path" as const,
          weight: 50,
          source_value: detail,
          current_values: ["index.js"],
        },
      ],
    });
    const groups =
      collection === "candidates" ? [nodes] : nodes.map((id) => [id]);
    const items: SourceToBundleComparisonResult["items"] = groups.map(
      (ids, index) => ({
        mapping_id: `stbc_item_${digest(index)}`,
        source_path: `src/file-${index}.js`,
        source_sha256: sha256,
        source_language: "javascript",
        status: "modified",
        confidence: "high",
        current_node_ids: ids,
        limitations: [detail],
        candidates: ids.map(candidate),
      }),
    );
    const report: SourceToBundleComparisonResult = {
      comparison_id: `stbc_${sha256}`,
      reference: { root_sha256: sha256, inventory_state: "complete" },
      application: {
        evidence_id: `ev_${sha256}`,
        graph_id: `jag_${sha256}`,
        root_artifact_sha256: sha256,
      },
      scoring: {
        algorithm: "rea-source-to-bundle-signals",
        minimum_candidate_score: 20,
        weights: [],
      },
      summary: {
        unchanged: 0,
        modified: items.length,
        removed: 0,
        split: 0,
        merged: 0,
        duplicated: 0,
        unknown: 0,
      },
      items,
      unmapped_current_node_ids: [],
      coverage: {
        status: "complete-within-inputs",
        reference_inventory_state: "complete",
        application_graph_status: "complete",
        retained_source_files: items.length,
        retained_application_nodes: nodes.length,
        candidate_evaluations: nodes.length,
      },
      evidence_links: [`ev_${sha256}`],
      limitations: [],
    };
    const read = (offset: number) => {
      const request =
        collection === "mappings"
          ? { collection, fields: ["limitations" as const] }
          : { collection, fields: ["signals" as const] };
      const result = projectAnalysisView(
        {
          evidenceId: `ev_${sha256}`,
          operation: "compare_source_to_bundle",
          predicateType: "fixture",
          normalizedResult: report,
          limitations: [],
        },
        { kind: "source-to-bundle", ...request, offset, limit: nodes.length },
      );
      if (!result.ok) throw result.error;
      const page = result.value;
      if (page.kind !== "source-to-bundle")
        throw new Error("Expected a source-to-bundle page");
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        ANALYSIS_VIEW_PAGE_BYTES,
      );
      return page;
    };
    const first = read(0);
    const next = first.coverage.next_offset;
    expect(next).toBe(first.items.length);
    if (next === null) throw new Error("Expected a continuation offset");
    const last = read(next);
    const rows = [...first.items, ...last.items];
    if (collection === "candidates") {
      expect(next).toBeLessThan(nodes.length);
      expect(last.items[0]).toMatchObject({
        mapping_id: items[0]!.mapping_id,
        candidate_index: next,
        current_node_id: nodes[next],
      });
      expect(rows).toHaveLength(nodes.length);
      nodes.forEach((current_node_id, candidate_index) =>
        expect(rows[candidate_index]).toMatchObject({
          mapping_id: items[0]!.mapping_id,
          candidate_index,
          current_node_id,
        }),
      );
    } else {
      expect(rows.map((row) => row.mapping_id)).toEqual(
        items.map((item) => item.mapping_id),
      );
    }
    expect(first.coverage.total).toBe(nodes.length);
    expect(last.coverage).toMatchObject({
      total: nodes.length,
      next_offset: null,
    });
  },
);
