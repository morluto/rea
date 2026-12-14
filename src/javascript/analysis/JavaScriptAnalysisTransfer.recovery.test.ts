import { expect, it } from "vitest";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { analyzeJavaScriptSemantics } from "../../domain/javascript/javascriptSemanticAnalysis.js";
import { projectJavaScriptModuleSemantics } from "../../domain/javascript/javascriptModuleSemanticIr.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  javaScriptForwardedTransferRecovery,
  javaScriptTransferByteBudget,
  measureJavaScriptModuleTransfer,
} from "./JavaScriptAnalysisTransfer.js";

it("distinguishes the adjustable transfer file ceiling from the fixed record and maximum ceilings", () => {
  const ir = analyzeJavaScriptSemantics(
    "export function add(value) { return value + 1; }",
  );
  const module = projectJavaScriptModuleSemantics(ir);
  const measured = measureJavaScriptModuleTransfer(module);
  let caught: unknown;
  try {
    measureJavaScriptModuleTransfer(module, measured.bytes - 1);
  } catch (cause) {
    caught = cause;
  }
  if (!(caught instanceof AnalysisResourceConstraintError))
    throw new Error("Expected a transfer ceiling refusal");
  const projected = projectAnalysisError(caught);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    details: {
      resource: "transport",
      reported_limits: {
        transfer_record_bytes: 8388608,
        transfer_file_bytes: measured.bytes - 1,
      },
    },
  });
  expect(projected.remediation.action).toContain(String(measured.bytes - 1));
  expect(projected.remediation.action).toMatch(
    /8388608.byte.*2147483648.byte.*no runtime override/iu,
  );
  expect(projected.remediation.action).toMatch(
    /source_paths.*effective file allowance/iu,
  );
  expect(projected.remediation.action).toMatch(/max_heap_mb does not raise/iu);
  expect(projected.remediation.action).toMatch(/repeated unchanged/iu);
  // Retained results and the parent heap determine this ceiling; it is not fixed.
  expect(projected.retry_class).toBe("change_first");
  expect(projected.details).not.toHaveProperty("refusal");
  const forwarded = javaScriptForwardedTransferRecovery(caught.reportedLimits);
  expect(forwarded).toEqual({
    measuredExhaustion: true,
    remediationAction: projected.remediation.action,
  });
  const recordOnly = javaScriptForwardedTransferRecovery({
    transfer_record_bytes: 8_388_608,
  })?.remediationAction;
  expect(recordOnly).toMatch(
    /effective transfer file ceiling follows.*parent.*heap/iu,
  );
  expect(recordOnly).toMatch(/record ceiling.*maximum.*no runtime override/iu);
  expect(javaScriptForwardedTransferRecovery(null)).toBeUndefined();
});

it("names the record ceiling as fixed when one fact exceeds it", () => {
  const name = "a".repeat(9 * 1024 * 1024);
  const module = projectJavaScriptModuleSemantics(
    analyzeJavaScriptSemantics(`let ${name}=1;`),
  );
  let caught: unknown;
  try {
    measureJavaScriptModuleTransfer(module);
  } catch (cause) {
    caught = cause;
  }
  if (!(caught instanceof AnalysisResourceConstraintError))
    throw new Error("Expected a transfer record refusal");
  const projected = projectAnalysisError(caught);
  expect(projected).toMatchObject({
    retry_class: "never",
    details: {
      refusal: {
        kind: "fixed_ceiling",
        allowance: "The JavaScript transfer record allowance",
        limit: 8_388_608,
        unit: "bytes",
      },
    },
  });
  expect(projected.remediation.action).not.toContain("NODE_OPTIONS");
  expect(
    javaScriptForwardedTransferRecovery(caught.reportedLimits),
  ).toMatchObject({ fixedAllowance: caught.fixedAllowance });
});

it("keeps the 2 GiB transfer file maximum fixed", () => {
  const maximum = 2_147_483_648;
  expect(javaScriptTransferByteBudget(maximum * 8)).toBe(maximum);
  expect(javaScriptTransferByteBudget(maximum * 16)).toBe(maximum);
  expect(
    javaScriptForwardedTransferRecovery({ transfer_file_bytes: maximum }),
  ).toEqual({
    retryable: false,
    fixedAllowance: {
      name: "The JavaScript transfer file allowance",
      kind: "bytes",
      limit: maximum,
      unit: "bytes",
      narrowing: expect.stringMatching(
        /fewer source_paths, does not raise this maximum/u,
      ),
    },
  });
});
