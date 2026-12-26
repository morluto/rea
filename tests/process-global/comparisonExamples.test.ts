import { expect, it, onTestFinished, vi } from "vitest";
import * as semantics from "../../src/domain/javascript/javascriptSemanticAnalysis.js";
import * as runtime from "../../src/domain/javascript/javascriptRuntimeReconciliation.js";

it("builds each comparison example only when that tool needs it and shares its Evidence", async () => {
  const analyze = vi.spyOn(semantics, "analyzeJavaScriptSemantics");
  const reconcile = vi.spyOn(runtime, "reconcileJavaScriptRuntime");
  onTestFinished(() => {
    analyze.mockRestore();
    reconcile.mockRestore();
  });
  const { toolContract } = await import("../../src/contracts/toolContracts.js");
  const { advertisedInputExamples } =
    await import("../../src/contracts/advertisedInputExamples.js");
  const versions = toolContract("compare_application_versions");
  const shapes = toolContract("compare_javascript_export_shapes");
  expect(analyze).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
  const shapeExamples = advertisedInputExamples(shapes);
  expect(shapeExamples).toHaveLength(1);
  expect(analyze).toHaveBeenCalledTimes(2);
  expect(reconcile).not.toHaveBeenCalled();
  const versionExamples = advertisedInputExamples(versions);
  expect(versionExamples).toHaveLength(1);
  expect(advertisedInputExamples(shapes)).toEqual(shapeExamples);
  expect(advertisedInputExamples(versions)).toEqual(versionExamples);
  expect(analyze).toHaveBeenCalledTimes(2);
  expect(reconcile).toHaveBeenCalledTimes(1);
});
