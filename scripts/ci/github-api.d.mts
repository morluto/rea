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

export function isGhRateLimitError(cause: unknown): boolean;

interface GitHubReadOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export function createGhReportingClient(options?: GitHubReadOptions): {
  apiRequest: GitHubApiRequest;
  apiHeadLookup: GitHubPullRequestHeadLookup;
};

export function createGhApiRequest(
  options?: GitHubReadOptions,
): GitHubApiRequest;

export type GitHubPullRequestHeadLookup = (
  repository: string,
  refs: readonly string[],
  budget: GitHubApiBudget,
) => Promise<unknown>;

export function createGhPullRequestHeadLookup(
  options?: GitHubReadOptions,
): GitHubPullRequestHeadLookup;

export function parseGitHubTimestamp(value: unknown): number;
