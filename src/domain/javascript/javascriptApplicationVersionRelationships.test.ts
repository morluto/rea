import { expect, it } from "vitest";

import type { JavaScriptApplicationGraph } from "./javascriptApplicationGraph.js";
import {
  graphComparisonInput,
  canonicalModuleGraphFixture,
} from "./javascriptApplicationGraph.fixture.js";
import { compareJavaScriptApplicationVersions } from "./javascriptApplicationVersionComparison.js";

const LEFT_SHA = "a".repeat(64);
const RIGHT_SHA = "b".repeat(64);
const NAMES = ["a", "b", "c", "d"] as const;
type ModuleName = (typeof NAMES)[number];
type Relation = "imports" | "contains";
type EdgeSpec = readonly [ModuleName, ModuleName, Relation];

const sourceDigest = (name: string): string =>
  name.charCodeAt(0).toString(16).padStart(64, "0");

const buildGraph = (
  artifactSha: string,
  edges: readonly EdgeSpec[],
): JavaScriptApplicationGraph =>
  canonicalModuleGraphFixture(artifactSha, NAMES, edges, (name) => ({
    source_sha256: sourceDigest(name),
  }));

const compare = (
  left: JavaScriptApplicationGraph,
  right: JavaScriptApplicationGraph,
) => {
  return compareJavaScriptApplicationVersions(
    graphComparisonInput(left, right),
  );
};

const BASE_EDGES: readonly EdgeSpec[] = [
  ["a", "b", "imports"],
  ["b", "c", "imports"],
  ["a", "c", "contains"],
  ["c", "b", "imports"],
];

it("keeps paired relationships unchanged regardless of observation order", () => {
  const left = buildGraph(LEFT_SHA, BASE_EDGES);
  const right = buildGraph(RIGHT_SHA, BASE_EDGES);
  const result = compare(left, right);
  expect(result.items).toHaveLength(NAMES.length);
  expect(result.items).toMatchObject(
    Array.from(NAMES, () => ({
      status: "unchanged",
      dimensions: [],
      limitations: [],
      match: { basis: "exact-module-source-digest" },
    })),
  );
  expect(
    compare(left, {
      ...right,
      nodes: [...right.nodes].reverse(),
      edges: [...right.edges].reverse(),
    }),
  ).toEqual(result);
});

it.each<{
  name: string;
  before: readonly EdgeSpec[];
  after: readonly EdgeSpec[];
  changed: readonly ModuleName[];
}>([
  {
    name: "relation kind",
    before: BASE_EDGES,
    after: [
      ["a", "b", "imports"],
      ["b", "c", "contains"],
      ["a", "c", "contains"],
      ["c", "b", "imports"],
    ],
    changed: ["b", "c"],
  },
  {
    name: "new inbound edge",
    before: [["a", "b", "imports"]],
    after: [
      ["a", "b", "imports"],
      ["c", "b", "imports"],
    ],
    changed: ["b", "c"],
  },
  {
    name: "new matched target",
    before: [["a", "b", "imports"]],
    after: [["a", "c", "imports"]],
    changed: ["a", "b", "c"],
  },
  {
    name: "reversed edge",
    before: [["a", "b", "imports"]],
    after: [["b", "a", "imports"]],
    changed: ["a", "b"],
  },
])(
  "reports exact endpoint changes for a $name",
  ({ before, after, changed }) => {
    const left = buildGraph(LEFT_SHA, before);
    const right = buildGraph(RIGHT_SHA, after);
    const result = compare(left, right);
    expect(result.items).toHaveLength(NAMES.length);
    for (const name of NAMES) {
      const path = `${name}.js`;
      const oldNode = left.nodes.find(
        ({ observations }) => observations[0]?.label === path,
      );
      const newNode = right.nodes.find(
        ({ observations }) => observations[0]?.label === path,
      );
      const affected = changed.includes(name);
      expect(
        result.items.find(
          ({ left_node_id }) => left_node_id === oldNode?.node_id,
        ),
        path,
      ).toMatchObject({
        right_node_id: newNode?.node_id,
        status: affected ? "changed" : "unchanged",
        dimensions: affected ? ["relationships"] : [],
        match: { basis: "exact-module-source-digest" },
      });
    }
  },
);
