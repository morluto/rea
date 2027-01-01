import { parse } from "@babel/parser";
import { traverseFast } from "@babel/types";

const limitName = /Limit|Budget|Exhausted|Exceeded/u;

/** @param {string} source */
const mayDeclareSubclass = (source) =>
  source.includes("class") && source.includes("extends");

/** @param {import("@babel/types").Expression | null | undefined} node */
const isLimitBase = (node) =>
  node?.type === "Identifier" &&
  (node.name === "Error" || node.name === "BinaryResourceFailure");

/** @param {string} source */
export const localLimitErrorClassCount = (source) => {
  if (!mayDeclareSubclass(source)) return 0;

  const classes = new Set();
  const tree = parse(source, {
    sourceType: "unambiguous",
    plugins: ["typescript"],
    attachComment: false,
  });
  /** @param {import("@babel/types").Node} node */
  const visit = (node) => {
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
  };
  for (const statement of tree.program.body) {
    const text = source.slice(
      statement.start ?? 0,
      statement.end ?? source.length,
    );
    if (
      text.includes("\\u") ||
      (mayDeclareSubclass(text) && limitName.test(text))
    )
      traverseFast(statement, visit);
  }
  return classes.size;
};
