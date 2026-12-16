import * as t from "@babel/types";
import { semanticWriteTargets } from "./javascriptAstValues.js";

export const isErasedJavaScriptDeclaration = (node: t.Node): boolean =>
  t.isTSInterfaceDeclaration(node) ||
  t.isTSTypeAliasDeclaration(node) ||
  t.isTSDeclareFunction(node) ||
  ((t.isVariableDeclaration(node) ||
    t.isClassDeclaration(node) ||
    t.isTSEnumDeclaration(node) ||
    t.isTSModuleDeclaration(node)) &&
    node.declare === true);

export const isUnmodeledJavaScriptRuntimeScope = (node: t.Node): boolean =>
  t.isTSModuleDeclaration(node) || t.isTSEnumDeclaration(node);

export const TYPE_ONLY_MODULE_SIDE_EFFECT_LIMITATION =
  "Compiler options are unavailable; inline type-only imports or re-exports may preserve a module side-effect dependency.";

export const isTypeOnlyImport = (
  node: t.ImportDeclaration | t.ImportSpecifier,
): boolean => node.importKind === "type" || node.importKind === "typeof";

export const isTypeOnlyExportDeclaration = (
  node: t.ExportNamedDeclaration | t.ExportAllDeclaration,
): boolean =>
  node.exportKind === "type" ||
  (t.isExportNamedDeclaration(node) &&
    node.declaration != null &&
    isErasedJavaScriptDeclaration(node.declaration));

export const semanticStaticModuleSource = (
  node: t.Node,
): t.StringLiteral | null => {
  if (t.isImportDeclaration(node))
    return isTypeOnlyImport(node) ? null : node.source;
  if (t.isExportAllDeclaration(node) || t.isExportNamedDeclaration(node))
    return isTypeOnlyExportDeclaration(node) ? null : (node.source ?? null);
  return null;
};

export const semanticImportEqualsSpecifier = (
  node: t.TSImportEqualsDeclaration,
): string | null =>
  node.importKind !== "type" &&
  t.isTSExternalModuleReference(node.moduleReference) &&
  t.isStringLiteral(node.moduleReference.expression)
    ? node.moduleReference.expression.value
    : null;

export const isTypeOnlyExportSpecifier = (node: t.ExportSpecifier): boolean =>
  node.exportKind === "type";

export const semanticRuntimeExportValueSources = (
  node: t.Node,
): readonly t.Node[] => {
  if (t.isExportDefaultDeclaration(node))
    return isErasedJavaScriptDeclaration(node.declaration)
      ? []
      : [node.declaration];
  if (
    !t.isExportNamedDeclaration(node) ||
    node.source != null ||
    isTypeOnlyExportDeclaration(node)
  )
    return [];
  const values: t.Node[] = [];
  if (t.isVariableDeclaration(node.declaration))
    for (const declaration of node.declaration.declarations)
      for (const target of semanticWriteTargets(declaration.id))
        values.push(target);
  else if (
    (t.isFunctionDeclaration(node.declaration) ||
      t.isClassDeclaration(node.declaration)) &&
    node.declaration.id != null
  )
    values.push(node.declaration.id);
  for (const specifier of node.specifiers)
    if (t.isExportSpecifier(specifier) && !isTypeOnlyExportSpecifier(specifier))
      values.push(specifier.local);
  return values;
};

export const hasOnlyInlineTypeImportSpecifiers = (
  node: t.ImportDeclaration,
): boolean =>
  !isTypeOnlyImport(node) &&
  node.specifiers.length > 0 &&
  node.specifiers.every(
    (specifier) =>
      t.isImportSpecifier(specifier) && isTypeOnlyImport(specifier),
  );

export const hasOnlyInlineTypeExportSpecifiers = (
  node: t.ExportNamedDeclaration,
): boolean =>
  !isTypeOnlyExportDeclaration(node) &&
  node.source != null &&
  node.specifiers.length > 0 &&
  node.specifiers.every(
    (specifier) =>
      t.isExportSpecifier(specifier) && isTypeOnlyExportSpecifier(specifier),
  );

export const hasUncertainTypeOnlyModuleSideEffect = (
  program: t.Program,
): boolean =>
  program.body.some(
    (node) =>
      (t.isImportDeclaration(node) &&
        hasOnlyInlineTypeImportSpecifiers(node)) ||
      (t.isExportNamedDeclaration(node) &&
        hasOnlyInlineTypeExportSpecifiers(node)),
  );
