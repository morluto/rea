import { expect, it } from "vitest";
import { AnalysisInputError } from "./analysisErrorCore.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import {
  runWithAnalysisRefusalSpelling,
  MCP_REFUSAL_SPELLING,
} from "./analysisRefusalSpelling.js";
import { redactExplicitFailure } from "./explicitSensitiveFailure.js";
import { composedCallerGuidance } from "./analysisErrorPresentation.js";
import { ProviderAdapterError } from "./providerAdapterError.js";
import {
  remapSelectorRecoveryParameter,
  type SelectorRecoveryPart,
} from "./selectorRecovery.js";

it("owns a frozen copy and omits an unavailable operation phrase", () => {
  const names = ["list_documents"];
  const parts: SelectorRecoveryPart[] = [
    { kind: "operations", names, prefix: "Call ", suffix: " first, or " },
    { kind: "text", text: "omit document and retry." },
  ];
  const failure = new AnalysisInputError("procedure_pseudo_code", {
    conformsToInputContract: true,
    userMessage: "Missing document.",
    selectorRecovery: parts,
  });
  names.push("unrelated");
  parts.push({ kind: "text", text: "changed" });
  expect(projectAnalysisError(failure).remediation.action).toBe(
    "Call list_documents first, or omit document and retry.",
  );
  const projected = runWithAnalysisRefusalSpelling(
    { ...MCP_REFUSAL_SPELLING, operationLabel: () => undefined },
    () => projectAnalysisError(failure),
  );
  expect(projected.remediation.action).toBe("omit document and retry.");
});

it("retains conforming input recovery and continuing guidance through redaction and composition", () => {
  const primary = new AnalysisInputError("procedure_pseudo_code", {
    conformsToInputContract: true,
    userMessage: "Missing marked-value.",
    selectorRecovery: [
      { kind: "text", text: "marked-value: " },
      {
        kind: "operations",
        names: ["search_procedures"],
        prefix: "Use ",
        suffix: ".",
      },
    ],
    continuingCallerGuidance: {
      selectorRecovery: [
        {
          kind: "operations",
          names: ["list_procedures"],
          prefix: "Continue with ",
          suffix: ".",
        },
      ],
    },
  });
  const clean = redactExplicitFailure(primary, ["marked-value"]);
  expect(clean).toBeInstanceOf(AnalysisInputError);
  expect((clean as AnalysisInputError).conformsToInputContract).toBe(true);
  const composed = new ProviderAdapterError(
    "fixture",
    "procedure_pseudo_code",
    composedCallerGuidance({ remediation: clean }),
  );
  const spelling = {
    ...MCP_REFUSAL_SPELLING,
    operationLabel: (operation: string) => "command:" + operation,
  };
  const [invocation, continuing] = runWithAnalysisRefusalSpelling(
    spelling,
    () => [
      projectAnalysisError(composed, "invocation"),
      projectAnalysisError(composed),
    ],
  );
  expect(invocation?.remediation.action).toContain("command:search_procedures");
  expect(continuing?.remediation.action).toBe(
    "Continue with command:list_procedures.",
  );
  expect(JSON.stringify([invocation, continuing])).not.toContain(
    "marked-value",
  );
});

it("rebinds parameter parts without modifying text or redacting canonical parameter names", () => {
  const parts: SelectorRecoveryPart[] = [
    { kind: "text", text: "Retry marked-secret by setting " },
    { kind: "parameter", name: "procedure" },
    { kind: "text", text: ' to "0x1000".' },
  ];
  const failure = new AnalysisInputError("get_call_graph", {
    conformsToInputContract: true,
    userMessage: "Missing procedure.",
    selectorRecovery: remapSelectorRecoveryParameter(
      parts,
      "procedure",
      "address",
    ),
  });
  const redacted = redactExplicitFailure(failure, ["marked-secret"]);
  expect(projectAnalysisError(redacted).remediation.action).toBe(
    'Retry [REDACTED] by setting address to "0x1000".',
  );
  const unchanged = remapSelectorRecoveryParameter(
    parts,
    "procedure",
    "address",
  );
  expect(unchanged[1]).toEqual({ kind: "parameter", name: "address" });
  expect(parts[1]).toEqual({ kind: "parameter", name: "procedure" });
});
