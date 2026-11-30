import { expect, it } from "vitest";
import { buildSyntheticJavaScriptApplicationGraph } from "../javascript/javascriptApplicationGraph.fixture.js";
import {
  javascriptFactGroupsViewRequestSchema,
  projectJavaScriptFactGroups,
} from "./javascriptFactsView.js";

it("returns the same fact groups for shallow and deep pages as for a full sort", () => {
  const graph = buildSyntheticJavaScriptApplicationGraph();
  const node = graph.nodes.find(({ observations }) => observations.length > 0);
  const observation = node?.observations[0];
  if (node === undefined || observation === undefined)
    throw new Error("Expected a fixture observation");
  const nodes = Array.from({ length: 97 }, (_, index) => ({
    ...node,
    node_id: `jag_node_${index.toString(16).padStart(64, "0")}`,
    observations: [
      {
        ...observation,
        properties: { channel: String((index * 37) % 97).padStart(2, "0") },
      },
    ],
  }));
  const page = (offset: number, limit: number) =>
    projectJavaScriptFactGroups(
      nodes,
      javascriptFactGroupsViewRequestSchema.parse({
        kind: "javascript-fact-groups",
        group_by: ["channel"],
        offset,
        limit,
      }),
    );
  const full = page(0, nodes.length);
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
    expect(page(offset, limit)).toEqual({
      total: nodes.length,
      rows: full.rows.slice(offset, offset + limit),
    });
});
