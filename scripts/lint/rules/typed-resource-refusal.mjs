const TYPED_KEYS = new Set([
  "fixedAllowance",
  "hostCapacity",
  "limit",
  "remediationAction",
  "measuredExhaustion",
]);

const keyName = (property) =>
  property.key?.type === "Identifier"
    ? property.key.name
    : property.key?.type === "Literal"
      ? String(property.key.value)
      : undefined;

const isTyped = (options) => {
  if (options === undefined) return false;
  if (options.type !== "ObjectExpression") return true;
  return options.properties.some(
    (property) =>
      property.type === "SpreadElement" || TYPED_KEYS.has(keyName(property)),
  );
};

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Type each resource refusal so recovery never falls back to generic worker-limit text.",
    },
    schema: [],
    messages: {
      untyped:
        "Type this resource constraint: pass fixedAllowanceOptions(...) for a fixed ceiling, hostCapacity for a launch-derived capacity, an AnalysisSettingLimit `limit` for an adjustable budget, an authored remediationAction, or measuredExhaustion: true for an observed exhaustion or occupied admission.",
    },
  },
  create(context) {
    return {
      NewExpression(node) {
        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "AnalysisResourceConstraintError"
        )
          return;
        if (!isTyped(node.arguments[4]))
          context.report({ node, messageId: "untyped" });
      },
    };
  },
};
