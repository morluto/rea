import { expect, it } from "vitest";
import { completeApplicationCoverage } from "../../domain/javascript/javascriptApplicationEvidenceSchemas.js";
import { JavaScriptArtifactGraphAccumulator } from "./JavaScriptArtifactGraphAccumulator.js";
import { artifactObservationEvidence } from "./JavaScriptArtifactGraphEvidence.js";

const nodeInput = (value: string, sha256 = "a".repeat(64)) => ({
  kind: "javascript-asset",
  identity: {
    strategy: "content-digest",
    stability: "global-exact",
    sha256,
  },
  observations: [
    {
      label: value,
      properties: { value },
      evidence: artifactObservationEvidence({
        sha256,
        path: "main.js",
        operation: "accumulator-test",
        coverage: completeApplicationCoverage(),
      }),
    },
  ],
});

it("updates held nodes and deduplicates observations across finalization", () => {
  const accumulator = new JavaScriptArtifactGraphAccumulator();
  const addRepeated = (label: string, digest?: string) => {
    const input = nodeInput(label, digest);
    return accumulator.addNode({
      ...input,
      observations: [...input.observations, ...input.observations],
    });
  };
  const held = addRepeated("雪😀");
  const other = addRepeated("other", "b".repeat(64));
  addRepeated("alpha");
  accumulator.addNode(nodeInput("beta"));

  const labels = (node: typeof held) =>
    node.observations.map(({ label }) => label).sort();
  const finalized = accumulator.nodes();
  expect(labels(held)).toEqual(["alpha", "beta", "雪😀"]);
  expect(finalized.map(({ node_id }) => node_id).toSorted()).toEqual(
    [held.node_id, other.node_id].toSorted(),
  );
  const identifiers = held.observations.map(
    ({ observation_id }) => observation_id,
  );
  expect(identifiers).toEqual(identifiers.toSorted());

  accumulator.addNode(nodeInput("later"));
  accumulator.addNode(nodeInput("alpha"));
  const expected = ["alpha", "beta", "later", "雪😀"];
  expect(labels(held)).toEqual(expected);
  const published = new Map(
    accumulator.nodes().map((node) => [node.node_id, labels(node)]),
  );
  expect(published.get(held.node_id)).toEqual(expected);
  expect(published.get(other.node_id)).toEqual(["other"]);
});
