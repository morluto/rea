export const mayImport = (sourceCode, matches) =>
  sourceCode.ast.body.some((statement) => {
    const node = statement.declaration ?? statement;
    return (
      node.type === "TSModuleDeclaration" ||
      (node.type === "ImportDeclaration" && matches(node))
    );
  });

export const findBinding = (sourceCode, identifier) => {
  for (
    let scope = sourceCode.getScope(identifier);
    scope !== null;
    scope = scope.upper
  ) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
  }
  return undefined;
};

export const unwrap = (node) =>
  node?.type === "ChainExpression" ? node.expression : node;

export const createExpressionUnwrapper =
  (...types) =>
  (node) => {
    while (node && types.includes(node.type))
      node = node.type === "AwaitExpression" ? node.argument : node.expression;
    return node;
  };

export const propertyName = (member) => {
  if (!member?.computed && member?.property?.type === "Identifier")
    return member.property.name;
  if (member?.computed && member.property?.type === "Literal")
    return member.property.value;
  return undefined;
};

export const constInitializer = (variable) => {
  if (variable?.defs.length !== 1) return null;
  const definition = variable.defs[0];
  if (
    definition?.type !== "Variable" ||
    definition.node?.type !== "VariableDeclarator" ||
    definition.node.id.type !== "Identifier" ||
    definition.parent?.kind !== "const" ||
    variable.references.some(
      (reference) => reference.isWrite() && !reference.init,
    )
  )
    return null;
  return definition.node.init;
};

const importSpecifier = (sourceCode, identifier, source) => {
  const definition = findBinding(sourceCode, identifier)?.defs[0];
  if (definition?.type !== "ImportBinding") return undefined;
  const declaration = definition.parent ?? definition.node.parent;
  if (declaration?.source?.value !== source) return undefined;
  return definition.node;
};

export const isModuleExport = (sourceCode, node, source, name) => {
  const target = unwrap(node);
  if (target?.type === "Identifier") {
    const specifier = importSpecifier(sourceCode, target, source);
    return (
      specifier?.type === "ImportSpecifier" &&
      (specifier.imported.name ?? specifier.imported.value) === name
    );
  }
  return (
    target?.type === "MemberExpression" &&
    propertyName(target) === name &&
    target.object?.type === "Identifier" &&
    importSpecifier(sourceCode, target.object, source)?.type ===
      "ImportNamespaceSpecifier"
  );
};

export const isVitestExport = (sourceCode, node, name) =>
  isModuleExport(sourceCode, node, "vitest", name);
