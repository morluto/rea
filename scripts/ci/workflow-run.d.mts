export function isGitHubId(value: unknown): value is string | number;
export const isRecent: (value: unknown, now: number, maxAge: number) => boolean;
export interface WorkflowPath {
  readonly file: string;
  readonly ref: string | null;
}
export interface NormalizedWorkflowRun {
  readonly workflowPath: WorkflowPath | null;
}
export function normalizeWorkflowRun<T extends Record<string, unknown>>(
  value: T,
): Omit<T, "workflowPath"> & NormalizedWorkflowRun;
