export const TEST_DEADLINE_MS = { source: 30_000, built: 120_000 } as const;

export const LONG_RUNNING_DEADLINE_MS = 300_000;

export const COVERAGE_DEADLINE_SCALE = 2;

export const HOSTED_RUNNER_DEADLINE_SCALE = 2;

const MIN_REPORT_RESERVE_MS = 5_000;

const MIN_REMAINING_DEADLINE_MS = 1_000;

export const remainingTestDeadline = (
  testDeadlineMs: number,
  elapsedMs: number,
): number | undefined => {
  if (!(testDeadlineMs > 0)) return undefined;
  const reserve = Math.max(MIN_REPORT_RESERVE_MS, testDeadlineMs / 10);
  return Math.max(
    MIN_REMAINING_DEADLINE_MS,
    Math.floor(testDeadlineMs - elapsedMs - reserve),
  );
};
