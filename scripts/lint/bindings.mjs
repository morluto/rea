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

const vitestImport = (sourceCode, identifier) => {
  const definition = findBinding(sourceCode, identifier)?.defs[0];
  if (definition?.type !== "ImportBinding") return undefined;
  const declaration = definition.parent ?? definition.node.parent;
  if (declaration?.source?.value !== "vitest") return undefined;
  return definition.node;
};

export const isVitestExport = (sourceCode, node, name) => {
  const target = unwrap(node);
  if (target?.type === "Identifier") {
    const specifier = vitestImport(sourceCode, target);
    return (
      specifier?.type === "ImportSpecifier" &&
      (specifier.imported.name ?? specifier.imported.value) === name
    );
  }
  return (
    target?.type === "MemberExpression" &&
    propertyName(target) === name &&
    target.object?.type === "Identifier" &&
    vitestImport(sourceCode, target.object)?.type === "ImportNamespaceSpecifier"
  );
};
