import { countedFindings, readBaseline } from "./counted-findings.mjs";

const { owners, counts } = readBaseline(
  "./provider-failure-classifier-baseline.json",
);
const ownerFiles = new Set(owners);

const isUnknownParameter = (parameter) => {
  const target =
    parameter.type === "AssignmentPattern"
      ? parameter.left
      : parameter.type === "TSParameterProperty"
        ? parameter.parameter
        : parameter;
  return target?.typeAnnotation?.typeAnnotation?.type === "TSUnknownKeyword";
};

const namesAnalysisError = (type) => {
  if (type === undefined || type === null) return false;
  if (type.type === "TSUnionType") return type.types.some(namesAnalysisError);
  return (
    type.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    type.typeName.name === "AnalysisError"
  );
};

const isClassifier = (node) =>
  node.params.some(isUnknownParameter) &&
  namesAnalysisError(node.returnType?.typeAnnotation);

export const createRule = (baseline) => ({
  meta: {
    type: "problem",
    docs: {
      description:
        "Classify raw provider failures through the shared ProviderOutcome classifier, not a new per-site function.",
    },
    schema: [],
    messages: {
      classifier:
        "Do not add a per-site `(cause: unknown) => AnalysisError` classifier. Classify the raw failure with classifyProviderFailure(cause, dialect), putting provider-specific refusals, command settings and file naming in that dialect.",
      stale:
        "provider-failure-classifier-baseline.json allows {{allowed}} per-site classifiers in this file but {{actual}} remain; lower the entry to {{actual}}.",
    },
  },
  create(context) {
    const findings = countedFindings(context, baseline, "classifier");
    if (ownerFiles.has(findings.filename)) return {};
    const visit = (node) => {
      if (isClassifier(node)) findings.add(node);
    };
    return {
      ArrowFunctionExpression: visit,
      FunctionDeclaration: visit,
      FunctionExpression: visit,
      "Program:exit": findings.report,
    };
  },
});

export default createRule(counts);
