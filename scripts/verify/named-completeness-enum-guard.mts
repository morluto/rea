import { readFile, glob } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript6";

import { COMPLETENESS_ENUM_MARKERS } from "./completeness-enum-guard.mjs";
import { markedLineNumbers } from "./reason-marker.mjs";
import { mayContainStringText } from "./string-literal-guard.mjs";

const enumArguments = (file: ts.SourceFile) => {
  const argumentsWithCalls: {
    argument: ts.Identifier;
    call: ts.CallExpression;
  }[] = [];
  let hasComplete = false;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && node.text === "complete")
      hasComplete = true;
    if (ts.isCallExpression(node)) {
      const { expression } = node;
      const argument = node.arguments[0];
      if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "enum" &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === "z" &&
        argument !== undefined &&
        ts.isIdentifier(argument)
      ) {
        argumentsWithCalls.push({ argument, call: node });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hasComplete ? argumentsWithCalls : [];
};

const literalTuple = (declaration: ts.Declaration | undefined) => {
  if (
    declaration === undefined ||
    !ts.isVariableDeclaration(declaration) ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    !(declaration.parent.flags & ts.NodeFlags.Const)
  )
    return undefined;
  let value = declaration.initializer;
  while (
    value !== undefined &&
    (ts.isAsExpression(value) ||
      ts.isSatisfiesExpression(value) ||
      ts.isParenthesizedExpression(value))
  ) {
    value = value.expression;
  }
  if (value === undefined || !ts.isArrayLiteralExpression(value))
    return undefined;
  const values: string[] = [];
  for (const element of value.elements) {
    if (!ts.isStringLiteralLike(element)) return undefined;
    values.push(element.text);
  }
  return values;
};

export const namedCompletenessEnumLines = (source: string): number[] => {
  if (!source.includes("enum") && !source.includes("\\u")) return [];
  if (!mayContainStringText(source, "complete")) return [];
  const file = ts.createSourceFile(
    "guard-source.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const calls = enumArguments(file);
  if (calls.length === 0) return [];

  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file.fileName ? file : undefined);
  const checker = ts
    .createProgram([file.fileName], options, host)
    .getTypeChecker();
  const marked = markedLineNumbers(source, COMPLETENESS_ENUM_MARKERS);
  return calls.flatMap(({ argument, call }) => {
    const values = literalTuple(
      checker.getSymbolAtLocation(argument)?.valueDeclaration,
    );
    if (!values?.includes("complete") || values.includes("summary")) return [];
    const { line } = file.getLineAndCharacterOfPosition(call.getStart(file));
    return marked.has(line) ? [] : [line + 1];
  });
};

if (import.meta.main) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const failures: string[] = [];
  for await (const path of glob("src/**/*.ts", {
    cwd: root,
    exclude: [
      "**/*.test.ts",
      "**/*.spec.ts",
      "**/*.fixture.ts",
      "src/domain/coverage.ts",
    ],
  })) {
    const source = await readFile(join(root, path), "utf8");
    for (const line of namedCompletenessEnumLines(source))
      failures.push(`${path}:${line}`);
  }
  if (failures.length > 0) {
    console.error(
      `Local completeness enum uses a named tuple. Use coverageStatusSchema from src/domain/coverage, or mark a detail level, lifecycle state or domain vocabulary with a reason.\n${failures.sort().join("\n")}`,
    );
    process.exitCode = 1;
  }
}
