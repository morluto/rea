import { DEFAULT_BINARY_NINJA_STARTUP_TIMEOUT_MS } from "../domain/analysisResourceLimits.js";
import type { AnalysisProviderSelector } from "../domain/providerSelection.js";
import {
  mcpPhaseBudgetRecovery,
  type McpPhaseBudget,
} from "./mcpStartupBudgets.js";

export const MCP_STARTUP_POLICY = {
  clientStartupTimeoutMs: 30_000,
  toolOperationHeadroomMs: 120_000,
  doctorStderrBytes: 64 * 1024,
} as const;

export const mcpDoctorDeadlineRecovery = (budget: McpPhaseBudget): string =>
  `${mcpPhaseBudgetRecovery(budget)} Codex startup_timeout_sec of ${String(MCP_STARTUP_POLICY.clientStartupTimeoutMs / 1000)} seconds is client guidance; REA does not enforce that figure as this deadline.`;

export interface McpToolTimeoutInputs {
  readonly analysisProvider: AnalysisProviderSelector;
  readonly binaryNinjaStartupTimeoutMs?: number;
  readonly ghidraStartupTimeoutMs: number;
  readonly ghidraDecompileTimeoutMs?: number;
  readonly hopperStartupTimeoutMs: number;
  readonly jebMcpTimeoutMs?: number;
  readonly providerRequestTimeoutMs?: number;
}

export const mcpStartupSources = (
  provider: AnalysisProviderSelector = "auto",
) => {
  const binaryNinja = provider === "binary-ninja-headless";
  return {
    binaryNinja,
    ghidra: !binaryNinja && provider !== "hopper",
    hopper: !binaryNinja && provider !== "ghidra",
  };
};

const providerStartup = (inputs: McpToolTimeoutInputs) => {
  const sources = mcpStartupSources(inputs.analysisProvider);
  if (sources.binaryNinja)
    return {
      ms:
        inputs.binaryNinjaStartupTimeoutMs ??
        DEFAULT_BINARY_NINJA_STARTUP_TIMEOUT_MS,
      control: "binary-ninja-headless.startup_timeout_ms",
    };
  const ghidraMs =
    inputs.ghidraStartupTimeoutMs + (inputs.ghidraDecompileTimeoutMs ?? 0);
  if (
    !sources.ghidra ||
    (sources.hopper && inputs.hopperStartupTimeoutMs >= ghidraMs)
  )
    return {
      ms: inputs.hopperStartupTimeoutMs,
      control: "hopper.startup_timeout_ms",
    };
  return {
    ms: ghidraMs,
    control:
      inputs.ghidraDecompileTimeoutMs === undefined
        ? "ghidra.startup_timeout_ms"
        : "ghidra.startup_timeout_ms or ghidra.decompile_timeout_seconds",
  };
};

const providerDeadline = (inputs: McpToolTimeoutInputs) => {
  let selected = providerStartup(inputs);
  if (
    inputs.jebMcpTimeoutMs !== undefined &&
    inputs.jebMcpTimeoutMs >= selected.ms
  )
    selected = { ms: inputs.jebMcpTimeoutMs, control: "jeb.mcp_timeout_ms" };
  if (
    inputs.providerRequestTimeoutMs !== undefined &&
    inputs.providerRequestTimeoutMs >= selected.ms
  )
    return {
      ms: inputs.providerRequestTimeoutMs,
      control: "the selected provider's request timeout",
    };
  return selected;
};

export const mcpProviderDeadlineAllowanceMs = (
  inputs: McpToolTimeoutInputs,
): number => providerDeadline(inputs).ms;

export const mcpProviderDeadlineControl = (
  inputs: McpToolTimeoutInputs,
): string => providerDeadline(inputs).control;

export const recommendedMcpToolTimeoutMs = (
  inputs: McpToolTimeoutInputs,
): number =>
  mcpProviderDeadlineAllowanceMs(inputs) +
  MCP_STARTUP_POLICY.toolOperationHeadroomMs;
