import { expect, it } from "vitest";
import { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
  MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
  WASM_ABSTRACT_REFERENCE_TYPES,
  wasmInterfaceEntryRepresentationBytes,
} from "../domain/wasm/wasmInterface.js";
import { WasmInterfaceBudget } from "../domain/wasm/wasmInterfaceBudget.js";

it("refuses typed WASM interface growth without asking the caller to wait", () => {
  const budget = new WasmInterfaceBudget();
  try {
    budget.reserve(DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES + 1);
    throw new Error("Expected a representation refusal");
  } catch (error) {
    if (!(error instanceof AnalysisResourceConstraintError)) throw error;
    const projected = projectAnalysisError(error);
    expect(projected).toMatchObject({
      retryable: false,
      details: {
        resource: "capacity",
        reported_limits: {
          maximum_bytes: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_interface_bytes",
          effective_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
          unit: "bytes",
          minimum: 1,
          maximum: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          default_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_wasm_artifact",
          control: "max_interface_bytes",
          effective_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
          unit: "bytes",
          range: {
            minimum: 1,
            maximum: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          },
          default_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
        },
      },
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
    expect(projected.remediation.action).toContain("max_interface_bytes");
    expect(projected.remediation.action).not.toContain("fixed count");
    expect(projected.remediation.action).not.toMatch(
      /Wait for an active analysis/u,
    );
  }
});

it("does not suggest an impossible increase at the runtime representation maximum", () => {
  const budget = new WasmInterfaceBudget(
    MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
  );
  try {
    budget.reserve(MAX_WASM_INTERFACE_REPRESENTATION_BYTES + 1);
    throw new Error("Expected serialization capacity refusal");
  } catch (error) {
    if (!(error instanceof AnalysisResourceConstraintError)) throw error;
    const projected = projectAnalysisError(error);
    expect(projected).toMatchObject({
      details: {
        reported_limits: {
          source: "request",
          maximum_bytes: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          maximum_supported_bytes: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
        },
        limit: {
          control_kind: "parameter",
          parameter: "max_interface_bytes",
          effective_value: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          unit: "bytes",
          minimum: 1,
          maximum: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          default_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_wasm_artifact",
          control: "max_interface_bytes",
          effective_value: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          unit: "bytes",
          range: {
            minimum: 1,
            maximum: MAX_WASM_INTERFACE_REPRESENTATION_BYTES,
          },
          default_value: DEFAULT_WASM_INTERFACE_REPRESENTATION_BYTES,
        },
      },
    });
    expect(projected.details?.limit).not.toHaveProperty("required_value");
    expect(projected.remediation.action).not.toContain(
      "Raise max_interface_bytes",
    );
  }
});

it("charges at least the serialized length of every reference type in a signature", () => {
  for (const type of WASM_ABSTRACT_REFERENCE_TYPES) {
    const params = Array.from({ length: 1000 }, () => type);
    const entry = {
      direction: "export" as const,
      module: null,
      name: "f",
      kind: "func" as const,
      index: 0,
      signature: { kind: "func" as const, params, results: [] },
      wat_form: "",
      issue: null,
    };
    expect(wasmInterfaceEntryRepresentationBytes(entry)).toBeGreaterThanOrEqual(
      JSON.stringify(entry).length,
    );
  }
});
