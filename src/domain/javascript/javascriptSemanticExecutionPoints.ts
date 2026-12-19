import * as t from "@babel/types";
import {
  javaScriptComputedDefinitionKey,
  semanticWriteSiteReadsFirst,
  semanticWriteSiteTarget,
  semanticWriteTargets,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import { childNodes } from "./javascriptSemanticTraversal.js";

export type JavaScriptExecutionKind =
  | "call"
  | "construction"
  | "tagged-template"
  | "property-read"
  | "property-write"
  | "destructuring"
  | "property-copy"
  | "iteration"
  | "enumeration"
  | "thenable"
  | "suspension"
  | "coercion"
  | "disposal"
  | "class-definition"
  | "decorator"
  | "dynamic-import"
  | "dynamic-scope"
  | "jsx-element"
  | "module-evaluation"
  | "unsupported-syntax";

export type JavaScriptExecution =
  | {
      readonly kind: "property-write";
      readonly node: t.Node;
      readonly operands: readonly t.Node[];
      readonly target: t.Node;
      readonly readsFirst: boolean;
    }
  | {
      readonly kind: Exclude<JavaScriptExecutionKind, "property-write">;
      readonly node: t.Node;
      readonly operands: readonly t.Node[];
    };

export interface JavaScriptExecutionOptions {
  readonly isObject?: (operand: t.Node) => boolean;
}

type Classifier<Node extends t.Node> = (
  node: Node,
  parent: t.Node | null,
  options: JavaScriptExecutionOptions,
) => readonly JavaScriptExecution[];

type TypeOnlyNode = Exclude<
  t.Flow | t.TSType | t.TSTypeElement,
  t.EnumDeclaration
>;
type ClassifiedType = Exclude<t.Node["type"], TypeOnlyNode["type"]>;

const typeOnlyAliases = ["Flow", "TSType", "TSTypeElement"] as const;

const none = (): readonly JavaScriptExecution[] => [];

const execution = (
  kind: Exclude<JavaScriptExecutionKind, "property-write">,
  node: t.Node,
  operands: readonly (t.Node | null | undefined)[],
): JavaScriptExecution => ({
  kind,
  node,
  operands: operands.filter((operand): operand is t.Node => operand != null),
});

const memberReceiver = (callee: t.Node): t.Node | undefined => {
  const expression = unwrapJavaScriptExpression(callee).node;
  return t.isMemberExpression(expression) ||
    t.isOptionalMemberExpression(expression)
    ? expression.object
    : undefined;
};

const argumentValues = (
  values: readonly (t.Node | null)[],
): readonly t.Node[] =>
  values.flatMap((value) =>
    value === null ? [] : [t.isSpreadElement(value) ? value.argument : value],
  );

const writeSite = (node: t.Node): readonly JavaScriptExecution[] => {
  const target = semanticWriteSiteTarget(node);
  if (target === null) return [];
  const receivers = [...semanticWriteTargets(target)].flatMap((leaf) =>
    t.isIdentifier(leaf) ? [] : [leaf.object],
  );
  return receivers.length === 0
    ? []
    : [
        {
          kind: "property-write",
          node,
          target,
          readsFirst: semanticWriteSiteReadsFirst(node),
          operands: receivers,
        },
      ];
};

const patternSource = (
  node: t.Node,
  pattern: t.Node,
  source: t.Node | null | undefined,
): readonly JavaScriptExecution[] =>
  t.isObjectPattern(pattern)
    ? [execution("destructuring", node, [source])]
    : t.isArrayPattern(pattern)
      ? [execution("iteration", node, [source])]
      : [];

const coercionOperands = (
  node: t.Node,
  parent: t.Node | null,
  isObject: (operand: t.Node) => boolean,
): readonly t.Node[] => {
  if (t.isBinaryExpression(node)) {
    if (["===", "!=="].includes(node.operator)) return [];
    if (node.operator === "instanceof") return [node.left, node.right];
    if (
      ["==", "!="].includes(node.operator) &&
      ((t.isThisExpression(node.left) && t.isThisExpression(node.right)) ||
        (isObject(node.left) && isObject(node.right)))
    )
      return [];
    return node.operator === "in" ? [node.left] : [node.left, node.right];
  }
  if (t.isUnaryExpression(node) && ["+", "-", "~"].includes(node.operator))
    return [node.argument];
  if (t.isUpdateExpression(node)) return [node.argument];
  if (
    t.isAssignmentExpression(node) &&
    !["=", "&&=", "||=", "??="].includes(node.operator)
  )
    return [node.left, node.right];
  if (
    (t.isMemberExpression(node) ||
      t.isOptionalMemberExpression(node) ||
      t.isObjectProperty(node) ||
      t.isObjectMethod(node) ||
      t.isClassProperty(node) ||
      t.isClassMethod(node) ||
      t.isClassAccessorProperty(node)) &&
    node.computed
  )
    return [
      t.isMemberExpression(node) || t.isOptionalMemberExpression(node)
        ? node.property
        : node.key,
    ];
  if (t.isTemplateLiteral(node) && !t.isTaggedTemplateExpression(parent))
    return node.expressions;
  return [];
};

const coercion: Classifier<t.Node> = (node, parent, options) => {
  const operands = coercionOperands(
    node,
    parent,
    options.isObject ?? (() => false),
  );
  return operands.length === 0 ? [] : [execution("coercion", node, operands)];
};

const call: Classifier<t.CallExpression | t.OptionalCallExpression> = (
  node,
) => [
  execution("call", node, [
    memberReceiver(node.callee),
    ...argumentValues(node.arguments),
  ]),
];

const member: Classifier<t.MemberExpression | t.OptionalMemberExpression> = (
  node,
  parent,
  options,
) => [
  execution("property-read", node, [node.object]),
  ...coercion(node, parent, options),
];

const computedMember: Classifier<t.Node> = coercion;

const classDecorators = (node: t.Class): readonly t.Decorator[] => [
  ...(node.decorators ?? []),
  ...node.body.body.flatMap((member) =>
    "decorators" in member ? (member.decorators ?? []) : [],
  ),
];

const computedDefinitionMembers = (node: t.Function | t.Class) => {
  if (t.isObjectMethod(node))
    return javaScriptComputedDefinitionKey(node, node.key) ? [node] : [];
  if (!t.isClass(node)) return [];
  return node.body.body.filter(
    (member): member is Extract<typeof member, { key: t.Node }> =>
      "key" in member && javaScriptComputedDefinitionKey(member, member.key),
  );
};

export const javaScriptDefinitionTimeExpressions = (
  node: t.Function | t.Class,
): t.Node[] => [
  ...(t.isClass(node) && node.superClass != null ? [node.superClass] : []),
  ...computedDefinitionMembers(node).map(({ key }) => key),
  ...(t.isClass(node) ? classDecorators(node) : []),
  ...(t.isClass(node)
    ? node.body.body.flatMap((member): t.Node[] =>
        t.isStaticBlock(member)
          ? [member]
          : (t.isClassProperty(member) || t.isClassPrivateProperty(member)) &&
              member.static &&
              member.value != null
            ? [member.value]
            : [],
      )
    : []),
];

export const javaScriptDefinitionKeyCoercions = (
  node: t.Function | t.Class,
): readonly t.Node[] =>
  computedDefinitionMembers(node).flatMap((member) =>
    coercionOperands(member, node, () => false),
  );

const classDefinition: Classifier<t.ClassDeclaration | t.ClassExpression> = (
  node,
) => [
  execution("class-definition", node, [node.superClass]),
  ...(classDecorators(node).length === 0
    ? []
    : [
        execution("decorator", node, [
          node,
          ...node.body.body.flatMap((member): t.Node[] =>
            !("decorators" in member) || (member.decorators ?? []).length === 0
              ? []
              : t.isClassMethod(member) || t.isClassPrivateMethod(member)
                ? [member]
                : "value" in member &&
                    member.value !== null &&
                    member.value !== undefined
                  ? [member.value]
                  : [],
          ),
        ]),
      ]),
];

const jsxElement: Classifier<t.JSXElement | t.JSXFragment> = (node) => {
  const operands: t.Node[] = [];
  const attributes = t.isJSXElement(node) ? node.openingElement.attributes : [];
  for (const attribute of attributes)
    if (t.isJSXSpreadAttribute(attribute)) operands.push(attribute.argument);
    else if (t.isJSXExpressionContainer(attribute.value))
      operands.push(attribute.value.expression);
  for (const child of node.children)
    if (t.isJSXExpressionContainer(child) || t.isJSXSpreadChild(child))
      operands.push(child.expression);
  return [
    execution(
      "jsx-element",
      node,
      operands.filter((operand) => !t.isJSXEmptyExpression(operand)),
    ),
  ];
};

const unsupported: Classifier<t.Node> = (node) => [
  execution("unsupported-syntax", node, childNodes(node)),
];

const moduleEvaluation: Classifier<t.Node> = (node) => [
  execution("module-evaluation", node, []),
];

const classifiers: {
  readonly [Type in ClassifiedType]: Classifier<
    Extract<t.Node, { type: Type }>
  >;
} = {
  File: none,
  Program: none,
  InterpreterDirective: none,
  Directive: none,
  DirectiveLiteral: none,
  BlockStatement: none,
  BreakStatement: none,
  ContinueStatement: none,
  DebuggerStatement: none,
  DoWhileStatement: none,
  EmptyStatement: none,
  ExpressionStatement: none,
  ForStatement: none,
  IfStatement: none,
  LabeledStatement: none,
  ReturnStatement: none,
  SwitchStatement: none,
  SwitchCase: none,
  ThrowStatement: none,
  TryStatement: none,
  CatchClause: (node) =>
    node.param == null ? [] : patternSource(node, node.param, undefined),
  WhileStatement: none,
  VariableDeclaration: none,
  StaticBlock: none,
  ClassBody: none,
  StringLiteral: none,
  NumericLiteral: none,
  NullLiteral: none,
  BooleanLiteral: none,
  RegExpLiteral: none,
  BigIntLiteral: none,
  TemplateElement: none,
  Identifier: none,
  ThisExpression: none,
  Super: none,
  MetaProperty: none,
  PrivateName: none,
  ArrayExpression: none,
  ObjectExpression: none,
  ConditionalExpression: none,
  LogicalExpression: none,
  SequenceExpression: none,
  ParenthesizedExpression: none,
  ArrowFunctionExpression: none,
  FunctionDeclaration: none,
  FunctionExpression: none,
  ClassPrivateMethod: none,
  ClassPrivateProperty: none,
  AssignmentPattern: none,
  ArrayPattern: none,
  ObjectPattern: none,
  RestElement: (node, parent) =>
    t.isObjectPattern(parent) ? [execution("property-copy", node, [])] : [],
  VoidPattern: none,
  ImportDeclaration: moduleEvaluation,
  ExportAllDeclaration: moduleEvaluation,
  ExportNamedDeclaration: (node, parent, options) =>
    node.source == null ? none() : moduleEvaluation(node, parent, options),
  ExportDefaultDeclaration: none,
  ExportSpecifier: none,
  ExportDefaultSpecifier: none,
  ExportNamespaceSpecifier: none,
  ImportDefaultSpecifier: none,
  ImportNamespaceSpecifier: none,
  ImportSpecifier: none,
  ImportAttribute: none,
  Import: none,
  ImportExpression: (node) => [
    execution("dynamic-import", node, [node.source, node.options]),
  ],
  CallExpression: call,
  OptionalCallExpression: call,
  NewExpression: (node) => [
    execution("construction", node, argumentValues(node.arguments)),
  ],
  TaggedTemplateExpression: (node) => [
    execution("tagged-template", node, [
      memberReceiver(node.tag),
      ...node.quasi.expressions,
    ]),
  ],
  Decorator: none,
  MemberExpression: member,
  OptionalMemberExpression: member,
  AssignmentExpression: (node, parent, options) => [
    ...writeSite(node),
    ...coercion(node, parent, options),
    ...patternSource(node, node.left, node.right),
  ],
  UpdateExpression: (node, parent, options) => [
    ...writeSite(node),
    ...coercion(node, parent, options),
  ],
  UnaryExpression: (node, parent, options) =>
    node.operator === "delete"
      ? writeSite(node)
      : coercion(node, parent, options),
  BinaryExpression: coercion,
  TemplateLiteral: coercion,
  ObjectProperty: computedMember,
  ObjectMethod: computedMember,
  ClassMethod: computedMember,
  ClassProperty: computedMember,
  ClassAccessorProperty: computedMember,
  ForInStatement: (node) => [
    ...writeSite(node),
    execution("enumeration", node, [node.right]),
  ],
  ForOfStatement: (node) => [
    ...writeSite(node),
    execution(node.await ? "thenable" : "iteration", node, [node.right]),
  ],
  SpreadElement: (node, parent) =>
    t.isObjectExpression(parent)
      ? [execution("property-copy", node, [node.argument])]
      : t.isArrayExpression(parent)
        ? [execution("iteration", node, [node.argument])]
        : [],
  VariableDeclarator: (node, parent) => [
    ...(t.isVariableDeclaration(parent) &&
    (parent.kind === "using" || parent.kind === "await using")
      ? [execution("disposal", node, [node.init ?? node.id])]
      : []),
    ...patternSource(node, node.id, node.init),
  ],
  AwaitExpression: (node) => [execution("thenable", node, [node.argument])],
  YieldExpression: (node) => [
    execution(node.delegate ? "iteration" : "suspension", node, [
      node.argument,
    ]),
  ],
  ClassDeclaration: classDefinition,
  ClassExpression: classDefinition,
  WithStatement: (node) => [execution("dynamic-scope", node, [node.object])],
  JSXElement: jsxElement,
  JSXFragment: jsxElement,
  JSXAttribute: none,
  JSXClosingElement: none,
  JSXEmptyExpression: none,
  JSXExpressionContainer: none,
  JSXSpreadChild: none,
  JSXIdentifier: none,
  JSXMemberExpression: none,
  JSXNamespacedName: none,
  JSXOpeningElement: none,
  JSXSpreadAttribute: none,
  JSXText: none,
  JSXOpeningFragment: none,
  JSXClosingFragment: none,
  TSAsExpression: none,
  TSSatisfiesExpression: none,
  TSTypeAssertion: none,
  TSNonNullExpression: none,
  TSInstantiationExpression: none,
  TSDeclareFunction: none,
  TSDeclareMethod: none,
  TSInterfaceDeclaration: none,
  TSInterfaceBody: none,
  TSTypeAliasDeclaration: none,
  TSTypeAnnotation: none,
  TSTypeParameterInstantiation: none,
  TSTypeParameterDeclaration: none,
  TSTypeParameter: none,
  TSQualifiedName: none,
  TSNamespaceExportDeclaration: none,
  TSExportAssignment: none,
  TSExternalModuleReference: none,
  TSEnumDeclaration: none,
  TSEnumBody: none,
  TSEnumMember: none,
  TSModuleDeclaration: none,
  TSModuleBlock: none,
  TSImportEqualsDeclaration: (node) => [
    t.isTSExternalModuleReference(node.moduleReference)
      ? execution("module-evaluation", node, [])
      : execution("property-read", node, []),
  ],
  TSParameterProperty: (node) => [
    {
      kind: "property-write",
      node,
      target: node.parameter,
      readsFirst: false,
      operands: [],
    },
  ],
  NumberLiteral: none,
  RegexLiteral: none,
  RestProperty: (node) => [execution("property-copy", node, [])],
  SpreadProperty: (node) => [execution("property-copy", node, [node.argument])],
  EnumDeclaration: unsupported,
  Placeholder: unsupported,
  V8IntrinsicIdentifier: unsupported,
  ArgumentPlaceholder: unsupported,
  BindExpression: unsupported,
  DoExpression: unsupported,
  ModuleExpression: unsupported,
  TopicReference: unsupported,
  StructBody: unsupported,
  StructDeclaration: unsupported,
};

const isTypeOnly = (node: t.Node): node is TypeOnlyNode =>
  !t.isEnumDeclaration(node) &&
  typeOnlyAliases.some((alias) => t.is(alias, node));

export const javaScriptExecutions = (
  node: t.Node,
  parent: t.Node | null,
  options: JavaScriptExecutionOptions = {},
): readonly JavaScriptExecution[] => {
  if (isTypeOnly(node)) return [];
  const classify = (classifiers as Partial<Record<string, Classifier<t.Node>>>)[
    node.type
  ];
  return classify === undefined
    ? unsupported(node, parent, options)
    : classify(node, parent, options);
};
