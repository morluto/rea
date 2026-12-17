export interface GitHubApiBudget {
  requests: number;
  startedAt: number;
  limitMs: number;
}

export type GitHubApiRequest = (
  method: string,
  endpoint: string,
  budget: GitHubApiBudget,
) => Promise<unknown>;

export function validateRepository(repository: unknown): string;

export function sameGitHubRepository(left: unknown, right: unknown): boolean;

export function createGhApiRequest(options?: {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): GitHubApiRequest;

export type GitHubPullRequestHeadLookup = (
  repository: string,
  refs: readonly string[],
  budget: GitHubApiBudget,
) => Promise<unknown>;

export function createGhPullRequestHeadLookup(options?: {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}): GitHubPullRequestHeadLookup;

export function parseGitHubTimestamp(value: unknown): number;
