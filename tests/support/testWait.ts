import { TestRunner, vi } from "vitest";

import { remainingTestDeadline, TEST_DEADLINE_MS } from "./testDeadlines.js";

export interface WaitForOptions {
  readonly interval?: number;
}

export const testWaitDeadline = (): number => {
  const testDeadlineMs =
    TestRunner.getCurrentTest()?.timeout ?? TEST_DEADLINE_MS.source;
  return remainingTestDeadline(testDeadlineMs, 0) ?? TEST_DEADLINE_MS.source;
};

export const waitFor = <T>(
  callback: () => T | Promise<T>,
  options: WaitForOptions = {},
): Promise<T> =>
  // oxlint-disable-next-line rea/project-wait-deadline -- the owning helper.
  vi.waitFor(callback, { ...options, timeout: testWaitDeadline() });
