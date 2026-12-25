import { countedFindings, readBaseline } from "./counted-findings.mjs";

const counts = readBaseline("./typed-resource-refusal-baseline.json");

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

export const createRule = (baseline) => ({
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
      stale:
        "typed-resource-refusal-baseline.json allows {{allowed}} untyped resource constraints in this file but {{actual}} remain; lower the entry to {{actual}}.",
    },
  },
  create(context) {
    const findings = countedFindings(context, baseline, "untyped");
    return {
      NewExpression(node) {
        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "AnalysisResourceConstraintError"
        )
          return;
        if (!isTyped(node.arguments[4])) findings.add(node);
      },
      "Program:exit": findings.report,
    };
  },
});

export default createRule(counts);
