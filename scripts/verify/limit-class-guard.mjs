import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";

const limitName = /Limit|Budget|Exhausted|Exceeded/u;

/** @param {import("@babel/types").Expression | null | undefined} node */
const isLimitBase = (node) =>
  node?.type === "Identifier" &&
  (node.name === "Error" || node.name === "BinaryResourceFailure");

/** @param {string} source */
export const localLimitErrorClassCount = (source) => {
  if (!source.includes("class") || !source.includes("extends")) return 0;
  if (!limitName.test(source) && !source.includes("\\u")) return 0;

  const classes = new Set();
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: ["typescript"],
    attachComment: false,
  });
  traverseFast(tree, (node) => {
    if (
      (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
      node.id &&
      limitName.test(node.id.name) &&
      isLimitBase(node.superClass)
    ) {
      classes.add(node);
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      limitName.test(node.id.name) &&
      node.init?.type === "ClassExpression" &&
      isLimitBase(node.init.superClass)
    ) {
      classes.add(node.init);
    }
  });
  return classes.size;
};
