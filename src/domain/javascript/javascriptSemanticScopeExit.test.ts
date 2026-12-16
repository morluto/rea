import * as t from "@babel/types";
import { expect, it } from "vitest";

import {
  semanticEffectTiming,
  semanticScopeExitEffect,
} from "./javascriptSemanticMutationInitializers.js";
import { indexJavaScriptBindingsWithReceiversSteps } from "./javascriptSemanticAnalysis.js";
import {
  completeSemanticSteps,
  traverseJavaScriptAst,
} from "./javascriptSemanticTraversal.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";

const timingOf = (body: string): string => {
  const parsed = parseJavaScriptSource(
    ["const state = source;", `{ using owned = state; ${body} }`].join("\n"),
  );
  if (parsed === null) throw new Error("Expected a valid fixture");
  const index = completeSemanticSteps(
    indexJavaScriptBindingsWithReceiversSteps(parsed.program),
  );
  let read: t.MemberExpression | undefined;
  let scope: t.BlockStatement | undefined;
  traverseJavaScriptAst(parsed.program, {
    enter: (node) => {
      if (
        t.isMemberExpression(node) &&
        t.isIdentifier(node.object, { name: "state" }) &&
        t.isIdentifier(node.property, { name: "value" })
      )
        read = node;
      if (
        t.isBlockStatement(node) &&
        node.body.some(
          (statement) =>
            t.isVariableDeclaration(statement) && statement.kind === "using",
        )
      )
        scope = node;
    },
  });
  if (read === undefined || scope === undefined)
    throw new Error("Expected a state.value read and a using block");
  return semanticEffectTiming(
    read,
    semanticScopeExitEffect(scope),
    index.bindings,
  );
};

it("places a using disposal after a read that runs before the block exits", () => {
  expect(timingOf("const kept = state.value;")).toBe("after");
});

it("does not place a using disposal after an instance field value read", () => {
  expect(
    timingOf("class Box { value = (target = state.value); } new Box();"),
  ).toBe("unknown");
});

it.each([
  ["a static field value", "class Box { static value = state.value; }"],
  ["a computed instance field name", "class Box { [state.value] = 1; }"],
])("places a using disposal after the read in %s", (_, body) => {
  expect(timingOf(body)).toBe("after");
});
