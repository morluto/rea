import { expect, it } from "vitest";

import { endpoints } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const graphqlEndpoints = (document: string) =>
  endpoints(`const document = ${JSON.stringify(document)};`);

it.each(["query Search($term: String!)", "query Search @cached"])(
  "ignores an operation without a selection set: %s",
  (document) => {
    expect(graphqlEndpoints(document)).toEqual([]);
  },
);

it.each([
  ["query Search($term: String!) { search { id } }", "Search", "query"],
  ["query Search @cached { search { id } }", "Search", "query"],
])("keeps a selection set after headers: %s", (document, value, type) => {
  expect(graphqlEndpoints(document)).toEqual([
    { kind: "network", value, mechanism: `graphql:${type}` },
  ]);
});
