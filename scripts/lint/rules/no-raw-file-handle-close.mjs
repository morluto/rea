import {
  createExpressionUnwrapper,
  findBinding,
  mayImport,
} from "../bindings.mjs";

const FS_PROMISES = new Set(["node:fs/promises", "fs/promises"]);
const FS = new Set(["node:fs", "fs"]);

const unwrap = createExpressionUnwrapper(
  "AwaitExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
  "ChainExpression",
);

const importedName = (specifier) =>
  specifier.type === "ImportSpecifier"
    ? (specifier.imported.name ?? specifier.imported.value)
    : "*";

const importedFrom = (sourceCode, identifier) => {
  const definition = findBinding(sourceCode, identifier)?.defs?.[0];
  if (definition?.type !== "ImportBinding") return undefined;
  const declaration = definition.parent;
  return {
    source: declaration?.source?.value,
    imported: importedName(definition.node),
  };
};

const callsImport = (sourceCode, call, modules, names) => {
  if (call?.type !== "CallExpression") return false;
  const callee = unwrap(call.callee);
  if (callee?.type === "Identifier") {
    const binding = importedFrom(sourceCode, callee);
    return (
      binding !== undefined &&
      modules.has(binding.source) &&
      names.has(binding.imported)
    );
  }
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    names.has(callee.property.name) &&
    callee.object.type === "Identifier"
  ) {
    const binding = importedFrom(sourceCode, callee.object);
    return (
      binding !== undefined &&
      binding.imported === "*" &&
      modules.has(binding.source)
    );
  }
  return false;
};

const OPEN = new Set(["open"]);
const DESCRIPTOR_CLOSE = new Set(["close", "closeSync"]);

const importsFileOperation = ({ source, specifiers }) => {
  const promises = FS_PROMISES.has(source.value);
  if (!promises && !FS.has(source.value)) return false;
  return specifiers.some((specifier) => {
    const name = importedName(specifier);
    if (name === "*") return true;
    return promises
      ? OPEN.has(name) || name === "FileHandle"
      : DESCRIPTOR_CLOSE.has(name);
  });
};

const opensFileHandle = (sourceCode, expression) => {
  const value = unwrap(expression);
  if (callsImport(sourceCode, value, FS_PROMISES, OPEN)) return true;
  return (
    value?.type === "CallExpression" &&
    value.callee.type === "MemberExpression" &&
    !value.callee.computed &&
    value.callee.property.name === "catch" &&
    callsImport(sourceCode, unwrap(value.callee.object), FS_PROMISES, OPEN)
  );
};

const namesFileHandle = (sourceCode, annotation) => {
  const type = annotation?.typeAnnotation ?? annotation;
  if (type?.type === "TSUnionType")
    return type.types.some((member) => namesFileHandle(sourceCode, member));
  if (type?.type !== "TSTypeReference") return false;
  const name = type.typeName;
  if (name?.type === "Identifier") {
    const binding = importedFrom(sourceCode, name);
    return (
      binding !== undefined &&
      FS_PROMISES.has(binding.source) &&
      binding.imported === "FileHandle"
    );
  }
  if (name?.type === "TSQualifiedName" && name.right.name === "FileHandle") {
    const binding =
      name.left.type === "Identifier"
        ? importedFrom(sourceCode, name.left)
        : undefined;
    return (
      binding !== undefined &&
      binding.imported === "*" &&
      FS_PROMISES.has(binding.source)
    );
  }
  return false;
};

const thisClass = (node) => {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "ArrowFunctionExpression") continue;
    if (
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration"
    ) {
      const method = current.parent;
      return method?.type === "MethodDefinition" &&
        method.value === current &&
        method.parent?.type === "ClassBody"
        ? { body: method.parent, isStatic: method.static === true }
        : undefined;
    }
    if (
      (current.type === "PropertyDefinition" ||
        current.type === "AccessorProperty") &&
      current.parent?.type === "ClassBody"
    )
      return { body: current.parent, isStatic: current.static === true };
    if (current.type === "StaticBlock" && current.parent?.type === "ClassBody")
      return { body: current.parent, isStatic: true };
  }
  return undefined;
};

const fieldHoldsFileHandle = (sourceCode, member) => {
  if (
    member.type !== "MemberExpression" ||
    member.computed ||
    member.object.type !== "ThisExpression"
  )
    return false;
  const property = member.property;
  const owner = thisClass(member);
  if (owner === undefined) return false;
  return owner.body.body.some((element) => {
    if (
      !owner.isStatic &&
      property.type === "Identifier" &&
      element.type === "MethodDefinition" &&
      element.kind === "constructor"
    )
      return element.value.params.some((parameter) => {
        if (parameter.type !== "TSParameterProperty") return false;
        const value = parameter.parameter;
        const id = value.type === "AssignmentPattern" ? value.left : value;
        return (
          id.type === "Identifier" &&
          id.name === property.name &&
          namesFileHandle(sourceCode, id.typeAnnotation)
        );
      });
    return (
      element.type === "PropertyDefinition" &&
      (element.static === true) === owner.isStatic &&
      element.key.type === property.type &&
      element.key.name === property.name &&
      (namesFileHandle(sourceCode, element.typeAnnotation) ||
        opensFileHandle(sourceCode, element.value))
    );
  });
};

const holdsFileHandle = (sourceCode, identifier) => {
  const variable = findBinding(sourceCode, identifier);
  if (variable === undefined) return false;
  for (const definition of variable.defs ?? []) {
    if (namesFileHandle(sourceCode, definition.name?.typeAnnotation))
      return true;
    if (
      definition.node?.type === "VariableDeclarator" &&
      opensFileHandle(sourceCode, definition.node.init)
    )
      return true;
  }
  for (const reference of variable.references ?? []) {
    const parent = reference.identifier?.parent;
    if (
      parent?.type === "AssignmentExpression" &&
      parent.left === reference.identifier &&
      opensFileHandle(sourceCode, parent.right)
    )
      return true;
  }
  return false;
};

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Close file handles and descriptors only through the src/filesystem/Owned* owners.",
    },
    schema: [],
    messages: {
      raw: "Close file handles and descriptors through OwnedFileHandle or withOwnedFileHandle (src/filesystem), which retain a failed close instead of losing it or masking the operation's own failure.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    if (!mayImport(sourceCode, importsFileOperation)) return {};
    return {
      CallExpression(node) {
        if (callsImport(sourceCode, node, FS, DESCRIPTOR_CLOSE)) {
          context.report({ node, messageId: "raw" });
          return;
        }
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.name !== "close"
        )
          return;
        const target = unwrap(callee.object);
        if (
          (target?.type === "Identifier" &&
            holdsFileHandle(sourceCode, target)) ||
          fieldHoldsFileHandle(sourceCode, target) ||
          opensFileHandle(sourceCode, target)
        )
          context.report({ node, messageId: "raw" });
      },
    };
  },
};
