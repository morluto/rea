export function setupPlanFailureMessage(options: {
  readonly planned: unknown;
  readonly plannedExecution: { readonly status: number | null };
  readonly plannedClaudeConfig: string;
  readonly plannedCodexConfig: string;
  readonly plannedCursorConfig: string;
}): string;
