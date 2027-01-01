import { expect, it } from "vitest";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { buildSyntheticJavaScriptApplicationGraph } from "../javascript/javascriptApplicationGraph.fixture.js";
import {
  javascriptFactGroupsViewRequestSchema,
  projectJavaScriptFactGroupSteps,
} from "./javascriptFactsView.js";

const factNodes = (
  properties: readonly Readonly<Record<string, string | null>>[],
) => {
  const graph = buildSyntheticJavaScriptApplicationGraph();
  const node = graph.nodes.find(({ observations }) => observations.length > 0);
  const observation = node?.observations[0];
  if (node === undefined || observation === undefined)
    throw new Error("Expected a fixture observation");
  return properties.map((values, index) => ({
    ...node,
    node_id: `jag_node_${index.toString(16).padStart(64, "0")}`,
    observations: [{ ...observation, properties: values }],
  }));
};

const page = (
  nodes: ReturnType<typeof factNodes>,
  offset: number,
  limit: number,
  group_by = ["channel"],
) =>
  completeSteps(
    projectJavaScriptFactGroupSteps(
      nodes,
      javascriptFactGroupsViewRequestSchema.parse({
        kind: "javascript-fact-groups",
        group_by,
        offset,
        limit,
      }),
    ),
  );

it("returns the same fact groups for shallow and deep pages as for a full sort", () => {
  const nodes = factNodes(
    Array.from({ length: 97 }, (_, index) => ({
      channel: String((index * 37) % 97).padStart(2, "0"),
    })),
  );
  const full = page(nodes, 0, nodes.length);
  expect(full.rows.map(({ properties }) => properties.channel)).toEqual(
    Array.from({ length: nodes.length }, (_, index) =>
      String(index).padStart(2, "0"),
    ),
  );
  for (const [offset, limit] of [
    [0, 1],
    [0, 7],
    [7, 7],
    [23, 1],
    [24, 1],
    [72, 20],
    [96, 5],
    [97, 1],
  ] as const)
    expect(page(nodes, offset, limit)).toEqual({
      total: nodes.length,
      rows: full.rows.slice(offset, offset + limit),
    });
});

it("preserves missing, null, Unicode and multiple-key ordering in small pages", () => {
  const nodes = factNodes([
    { channel: "😀", operation: "send" },
    {},
    { channel: "z", operation: "send" },
    { channel: null, operation: "send" },
    { channel: "é", operation: "send" },
    { channel: "", operation: "send" },
    { channel: "a", operation: "send" },
    { channel: "a", operation: "on" },
  ]);
  const keys = ["channel", "operation"];
  const full = page(nodes, 0, nodes.length, keys);
  expect(full.rows.map(({ properties }) => properties)).toEqual([
    { channel: "", operation: "send" },
    { channel: "a", operation: "on" },
    { channel: "a", operation: "send" },
    { channel: "z", operation: "send" },
    { channel: "é", operation: "send" },
    { channel: "😀", operation: "send" },
    {},
    { channel: null, operation: "send" },
  ]);
  for (const [offset, limit] of [
    [0, 1],
    [0, 2],
    [1, 1],
    [1, 2],
    [2, 2],
    [7, 3],
    [8, 1],
  ] as const)
    expect(page(nodes, offset, limit, keys)).toEqual({
      total: nodes.length,
      rows: full.rows.slice(offset, offset + limit),
    });
});

it("handles empty and single-group pages without losing distinct-node counts", () => {
  expect(page([], 0, 1)).toEqual({ rows: [], total: 0 });
  const nodes = factNodes([{ channel: "only" }, { channel: "only" }]);
  expect(page(nodes, 0, 1)).toEqual({
    rows: [
      { properties: { channel: "only" }, observation_count: 2, node_count: 2 },
    ],
    total: 1,
  });
  expect(page(nodes, 1, 1)).toEqual({ rows: [], total: 1 });
});
