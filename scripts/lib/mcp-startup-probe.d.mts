import type { McpStartupBudgets } from "../../src/config/mcpStartupBudgets.js";
import type { VerifierCommands } from "./verifier-command-owner.mjs";

interface McpProcessOptions {
  readonly commands?: Pick<VerifierCommands, "adopt">;
  readonly command: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly policy: McpStartupBudgets;
}

interface McpModuleProfileOptions extends McpProcessOptions {
  readonly packageName: string;
}

interface RssMeasurement {
  readonly supported: boolean;
  readonly method: string | null;
  readonly peak_bytes: number | null;
}

export function measureMcpStartup(options: McpProcessOptions): Promise<{
  readonly process_started_to_initialized_ms: number;
  readonly initialized_to_tools_list_ms: number;
  readonly process_started_to_tools_list_ms: number;
  readonly listed_tool_count: number;
  readonly rss: RssMeasurement;
}>;

export function profileMcpModuleLoading(
  options: McpModuleProfileOptions,
): Promise<{
  readonly supported: true;
  readonly method: "node-debug-esm";
  readonly unique_file_modules: number;
  readonly unique_package_modules: number;
  readonly unique_dependency_modules: number;
  readonly debug_lines: number;
  readonly truncated: boolean;
}>;

export function parseLinuxVmRssBytes(status: string): number | null;

export function createEsmModuleProfileCollector(packageName?: string): {
  append(chunk: string): void;
  result(): {
    readonly supported: true;
    readonly method: "node-debug-esm";
    readonly unique_file_modules: number;
    readonly unique_package_modules: number;
    readonly unique_dependency_modules: number;
    readonly debug_lines: number;
    readonly truncated: boolean;
  };
};
