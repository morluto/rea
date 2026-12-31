import { expect, it } from "vitest";
import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";
import { createJavaScriptGraphqlScan } from "./javascriptGraphqlOperations.js";
import { indexJavaScriptBindingsWithReceiversSteps } from "./javascriptSemanticAnalysis.js";
import {
  completeSemanticSteps,
  traverseJavaScriptAst,
} from "./javascriptSemanticTraversal.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";

it.each([
  [
    "direct marker",
    'locationOffset:{line:1,column:1},body:"query Old { x }",body:"query Current { x }"',
    ["Current"],
  ],
  [
    "marker in an inline spread",
    '...{locationOffset:{line:1,column:1}},body:"query Old { x }",body:"query Current { x }"',
    ["Current"],
  ],
  [
    "marker in nested inline spreads",
    '...{...{locationOffset:{line:1,column:1}}},body:"query Old { x }",body:"query Current { x }"',
    ["Current"],
  ],
  [
    "overwritten Source in an inline spread",
    '...{locationOffset:{line:1,column:1},body:"query Old { x }"},body:"query Current { x }"',
    ["Current"],
  ],
  [
    "unknown final body after an inline Source",
    '...{locationOffset:{line:1,column:1},body:"query Old { x }"},...runtimeOptions',
    [],
  ],
  [
    "nested inline Sources with an unrelated nested Source",
    '...{...{locationOffset:{line:1,column:1},body:"query Old { x }"},body:"query Middle { x }"},body:"query Current { x }",metadata:{locationOffset:{line:1,column:1},body:"query Independent { x }"}',
    ["Current", "Independent"],
  ],
  [
    "unknown later body with an owned marker",
    'locationOffset:{line:1,column:1},body:"query Old { x }",...runtimeOptions',
    [],
  ],
  [
    "ordinary nested metadata",
    'metadata:{locationOffset:{line:1,column:1}},body:"query Plain { x }"',
    ["Plain"],
  ],
  [
    "unknown computed property after the body",
    'locationOffset:{line:1,column:1},body:"query Old { x }",[key]:runtimeValue',
    [],
  ],
] as const)(
  "preserves Source body ownership for %s",
  (_name, fields, expected) => {
    const result = analyzeJavaScriptStaticSource(`const source={${fields}};`);
    expect(
      result.endpoints
        .filter(({ mechanism }) => mechanism === "graphql:query")
        .map(({ value }) => value),
    ).toEqual(expected);
  },
);

it("retains the final body of a Source with more overwritten bodies than call arguments allow", () => {
  const parsed = parseJavaScriptSource(`const source = {
    ...{locationOffset: { line: 1, column: 1 },
      ${'body:"query Overwritten { x }",'.repeat(130_000)}},
    body: "query Active { x }",
    note: "query Unrelated { x }",
  };`);
  if (parsed === null) throw new Error("The Source fixture did not parse");
  const scan = createJavaScriptGraphqlScan(
    completeSemanticSteps(
      indexJavaScriptBindingsWithReceiversSteps(parsed.program),
    ),
  );
  const found: string[] = [];
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      const operation = scan.inspect(node);
      if (operation !== undefined) found.push(operation.value);
    },
  });
  for (const operation of scan.finish())
    if (operation !== undefined) found.push(operation.value);
  expect(found.sort()).toEqual(["Active", "Unrelated"]);
});
