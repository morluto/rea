import { describe, expect, it } from "vitest";

import type { JavaScriptApplicationGraph } from "./javascriptApplicationGraph.js";
import {
  graphComparisonInput,
  canonicalModuleGraphFixture,
} from "./javascriptApplicationGraph.fixture.js";
import { compareJavaScriptApplicationVersions } from "./javascriptApplicationVersionComparison.js";

const LEFT_SHA = "a".repeat(64);
const RIGHT_SHA = "b".repeat(64);

const digest = (value: number): string => value.toString(16).padStart(64, "0");

const buildGraph = (
  artifactSha: string,
  changed: number,
): JavaScriptApplicationGraph =>
  canonicalModuleGraphFixture(
    artifactSha,
    ["a", "b", "c", "d"],
    [["a", "b", "imports"]],
    (_name, index) => ({
      structural_fingerprint_sha256: digest(index + 1),
      structural_fingerprint_algorithm: "fixture",
      source_sha256: digest(index === 1 || index === 3 ? changed : 0),
    }),
  );

describe("application change graph", () => {
  it("anchors each changed_from edge to its own right-hand observation", () => {
    const left = buildGraph(LEFT_SHA, 1);
    const right = buildGraph(RIGHT_SHA, 2);
    const result = compareJavaScriptApplicationVersions(
      graphComparisonInput(left, right),
    );
    const changedFrom = result.graph.edges.filter(
      ({ relation }) => relation === "changed_from",
    );
    expect(changedFrom).toHaveLength(2);
    for (const edge of changedFrom) {
      const source = right.nodes.find(
        ({ node_id: id }) => id === edge.source_node_id,
      );
      const target = left.nodes.find(
        ({ node_id: id }) => id === edge.target_node_id,
      );
      expect(source?.observations[0]?.label).toBe(
        target?.observations[0]?.label,
      );
      expect(edge.evidence.artifact).toEqual(
        source?.observations[0]?.evidence.artifact,
      );
      expect(edge.evidence.location).toEqual(
        source?.observations[0]?.evidence.location,
      );
    }
  });
});
