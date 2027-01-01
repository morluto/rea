import ts from "typescript6";
import { mayContainStringText } from "./string-literal-guard.mjs";

const FIXED_CEILING_HELPERS = new Map([
  ["fixedAllowanceOptions", 0],
  ["fixedNativeAllowance", 0],
  ["fixedProducerInputAllowance", 1],
  ["artifactFixedLimitFailure", 0],
]);

const FIXED_ALLOWANCE = "fixedAllowance";
const HELPER_NAMES = [...FIXED_CEILING_HELPERS.keys()];

const OWNER_KEYS = new Set([
  "limit",
  FIXED_ALLOWANCE,
  "hostCapacity",
  "measuredExhaustion",
]);

const propertyName = (property) =>
  property.name !== undefined &&
  (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ? property.name.text
    : undefined;

const unwrapExpression = (node) => {
  while (
    node !== undefined &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isTypeAssertionExpression(node))
  )
    node = node.expression;
  return node;
};

const forwardsListenerRecovery = (resource, options) => {
  const literal = unwrapExpression(options);
  if (
    resource === undefined ||
    !ts.isStringLiteral(resource) ||
    resource.text !== "transport" ||
    literal === undefined ||
    !ts.isObjectLiteralExpression(literal)
  )
    return false;
  const cause = literal.properties.find(
    (property) => propertyName(property) === "cause",
  );
  const action = namedProperty(literal, "remediationAction")?.initializer;
  const diagnostics = unwrapExpression(
    namedProperty(literal, "diagnostics")?.initializer,
  );
  if (
    cause === undefined ||
    !ts.isShorthandPropertyAssignment(cause) ||
    action === undefined ||
    !ts.isPropertyAccessExpression(action) ||
    action.name.text !== "remediationAction" ||
    !ts.isIdentifier(action.expression) ||
    action.expression.text !== cause.name.text ||
    diagnostics === undefined ||
    !ts.isObjectLiteralExpression(diagnostics)
  )
    return false;
  const failure = unwrapExpression(
    namedProperty(diagnostics, "listener_failure")?.initializer,
  );
  return (
    failure !== undefined &&
    ts.isObjectLiteralExpression(failure) &&
    namedProperty(failure, "kind") !== undefined &&
    namedProperty(diagnostics, "listener_phase") !== undefined
  );
};

const normalized = (node, source) =>
  node.getText(source).replace(/\s+/gu, " ").trim();

const namedProperty = (literal, name) =>
  literal.properties.find(
    (property) =>
      ts.isPropertyAssignment(property) && propertyName(property) === name,
  );

const allowanceText = (node, source) => {
  if (!ts.isObjectLiteralExpression(node)) return normalized(node, source);
  const name = namedProperty(node, "name");
  return name === undefined
    ? normalized(node, source)
    : normalized(name.initializer, source);
};

const authoredOnly = (options) => {
  const option = unwrapExpression(options);
  if (option === undefined) return 0;
  if (ts.isConditionalExpression(option))
    return authoredOnly(option.whenTrue) + authoredOnly(option.whenFalse);
  return ts.isObjectLiteralExpression(option) &&
    !option.properties.some(
      (property) =>
        ts.isSpreadAssignment(property) ||
        OWNER_KEYS.has(propertyName(property)),
    ) &&
    option.properties.some(
      (property) => propertyName(property) === "remediationAction",
    )
    ? 1
    : 0;
};

/**
 * Collect fixed-ceiling declaration lines and refusals whose only recovery
 * is an authored remediationAction. Forwarded or inferred options keep
 * their existing treatment.
 *
 * @param {string} content
 * @param {string} path
 */
export const fixedCeilingFacts = (content, path) => {
  const countAuthored =
    content.includes("AnalysisResourceConstraintError") ||
    content.includes("parseLimitConstraint");
  const declarations = new Map();
  let authoredOnlyRefusals = 0;
  if (
    !countAuthored &&
    !mayContainStringText(content, FIXED_ALLOWANCE) &&
    !HELPER_NAMES.some((name) => content.includes(name))
  )
    return { declarations, authoredOnlyRefusals };
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const record = (allowance, node) => {
    const text = allowanceText(allowance, source);
    if (!declarations.has(text))
      declarations.set(
        text,
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      );
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const index = FIXED_CEILING_HELPERS.get(name);
      if (index !== undefined && node.arguments[index] !== undefined)
        record(node.arguments[index], node);
      if (countAuthored && name === "parseLimitConstraint")
        authoredOnlyRefusals += authoredOnly(node.arguments[3]);
    } else if (
      countAuthored &&
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "AnalysisResourceConstraintError"
    ) {
      const options = node.arguments?.[4];
      if (!forwardsListenerRecovery(node.arguments?.[1], options))
        authoredOnlyRefusals += authoredOnly(options);
    } else if (
      ts.isPropertyAssignment(node) &&
      propertyName(node) === FIXED_ALLOWANCE &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      record(node.initializer, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { declarations, authoredOnlyRefusals };
};
