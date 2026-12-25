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

it.each([
  "query Search($term) { search { id } }",
  "query Search @cached(ttl) { search { id } }",
  "query Search @cached() { search { id } }",
])("uses GraphQL grammar to reject a malformed header: %s", (document) => {
  expect(graphqlEndpoints(document)).toEqual([]);
});

it("keeps an operation with a valid header and a partial selection", () => {
  expect(
    graphqlEndpoints(
      'query Search($input: Filter = { q: "(" }) @cached(ttl: 10) { search',
    ),
  ).toEqual([{ kind: "network", value: "Search", mechanism: "graphql:query" }]);
});
