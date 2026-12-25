import { TestRunner } from "vitest";

import { remainingTestDeadline } from "./testDeadlines.js";

export const runningTestDeadline = (): number | undefined => {
  const test = TestRunner.getCurrentTest();
  const started = test?.result?.startTime;
  if (test === undefined || started === undefined) return undefined;
  const now = performance.timeOrigin + performance.now();
  return remainingTestDeadline(test.timeout, now - started);
};
