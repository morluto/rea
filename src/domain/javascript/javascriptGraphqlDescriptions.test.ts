import { expect, it } from "vitest";
import { parse as parseGraphql } from "graphql";
import { endpoints } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const selection = "{ user(id: $id) { id } }";

it.each([
  ["string", `"Loads one user." query GetUser($id: ID!) ${selection}`],
  ["empty string", `"" query GetUser($id: ID!) ${selection}`],
  [
    "string with escapes",
    `"Loads \\"one\\" user \\\\" query GetUser($id: ID!) ${selection}`,
  ],
  [
    "block string",
    `\n"""\nLoads one user, "by id".\n# not a comment\n"""\nquery GetUser($id: ID!) ${selection}`,
  ],
  [
    "string with Unicode escapes",
    `"\\u00e9 \\u{1F600} \\uD83D\\uDE00" query GetUser($id: ID!) ${selection}`,
  ],
  ["empty block string", `"""""" query GetUser($id: ID!) ${selection}`],
  [
    "block string with an escaped delimiter",
    `"""Loads \\""" one user""" query GetUser($id: ID!) ${selection}`,
  ],
  [
    "comments around the description",
    `# header\n"Loads one user." # note\nquery GetUser($id: ID!) ${selection}`,
  ],
  ["variable string", `query GetUser("User id." $id: ID!) ${selection}`],
  [
    "variable block string",
    `query GetUser(\n  """User id."""\n  $id: ID!\n) ${selection}`,
  ],
  [
    "operation and variable",
    `"Loads one user." query GetUser("User id." $id: ID!) ${selection}`,
  ],
])("recognizes a GraphQL operation described by: %s", (_name, document) => {
  expect(parseGraphql(document).definitions).toMatchObject([
    { kind: "OperationDefinition", name: { value: "GetUser" } },
  ]);
  const expected = [
    { kind: "network", value: "GetUser", mechanism: "graphql:query" },
  ];
  expect(endpoints(`const document = ${JSON.stringify(document)};`)).toEqual(
    expected,
  );
  const template = document.replaceAll("\\", "\\\\");
  expect(endpoints(`const document = gql\`${template}\`;`)).toEqual(expected);
});

it.each(["mutation", "subscription"])(
  "keeps the operation type of a described %s",
  (type) => {
    const document = `"""Follows a user.""" ${type} FollowUser { user }`;
    expect(endpoints(`const document = ${JSON.stringify(document)};`)).toEqual([
      { kind: "network", value: "FollowUser", mechanism: `graphql:${type}` },
    ]);
  },
);

it.each([
  ["quoted prose", '"Loads one user." query string parameters'],
  ["quoted text alone", '"query GetUser { user }"'],
  ["anonymous operation", '"Loads one user." query { user }'],
  ["described fragment", '"Fields." fragment UserFields on User { id }'],
  [
    "leading fragment",
    "fragment UserFields on User { id } query GetUser { user }",
  ],
  ["text before the operation", 'Example: "Loads." query GetUser { user }'],
  ["two descriptions", '"One." "Two." query GetUser { user }'],
  ["unterminated string", '"Loads one user. query GetUser { user }'],
  ["line break in a string", '"Loads one\nuser." query GetUser { user }'],
  [
    "escaped line break in a string",
    '"Loads one\\\nuser." query GetUser { user }',
  ],
  ["unknown escape", '"\\q" query GetUser { user }'],
  ["invalid Unicode escape", '"\\uZZZZ" query GetUser { user }'],
  ["unpaired surrogate escape", '"\\uD83D" query GetUser { user }'],
  ["surrogate code point", '"\\u{D83D}" query GetUser { user }'],
  ["code point out of range", '"\\u{110000}" query GetUser { user }'],
  ["unpaired surrogate", '"\uD83D" query GetUser { user }'],
  ["unpaired block surrogate", '"""\uD83D""" query GetUser { user }'],
  ["unterminated block string", '"""Loads one user. query GetUser { user }'],
  [
    "block string closed only by an escaped delimiter",
    '"""Loads one user. \\""" query GetUser { user }',
  ],
  ["trailing escape", '"Loads one user.\\'],
  ["described non-variable", 'query GetUser("User id." id: ID!) { user }'],
  ["string argument", 'query GetUser("User id.") { user }'],
])("does not report a GraphQL operation for: %s", (_name, text) => {
  expect(endpoints(`const text = ${JSON.stringify(text)};`)).toEqual([]);
});

it("reports a described graphql-tag document and its source body once", () => {
  const body = '"Loads one user." query GetUser { user }';
  expect(
    endpoints(
      `export {}; const document = { kind: "Document", definitions: [{ kind: "OperationDefinition", operation: "query", description: { kind: "StringValue", value: "Loads one user.", block: false }, name: { kind: "Name", value: "GetUser" } }], loc: { start: 0, end: ${body.length}, source: { body: ${JSON.stringify(body)}, name: "GraphQL request", locationOffset: { line: 1, column: 1 } } } };`,
    ),
  ).toEqual([
    { kind: "network", value: "GetUser", mechanism: "graphql:query" },
  ]);
});
