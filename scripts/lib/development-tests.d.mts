export interface DevelopmentTestRequest {
  readonly mode: "local" | "changed" | "focused";
  readonly paths: readonly string[];
  readonly base: string;
  readonly dryRun: boolean;
}

export function unrelatedTestBaseMessage(base: string): string;

export function parseDevelopmentTestRequest(
  mode: string,
  arguments_: readonly string[],
): DevelopmentTestRequest;

export function developmentTestPlan(
  request: DevelopmentTestRequest,
  baseCommit?: string,
  resolvedPaths?: readonly string[],
): {
  readonly needsBuild: boolean;
  readonly artifactTasks: readonly string[];
  readonly vitestArguments: readonly string[];
};
