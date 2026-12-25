import { setImmediate } from "node:timers/promises";

export const yieldAnalysis = async (
  checkActive?: () => void,
): Promise<void> => {
  checkActive?.();
  await setImmediate();
  checkActive?.();
};

export const runAnalysisSteps = async <Value>(
  steps: Iterator<void, Value, void>,
  checkActive?: () => void,
): Promise<Value> => {
  let deadline = performance.now() + 8;
  try {
    for (;;) {
      checkActive?.();
      const step = steps.next();
      if (step.done) {
        checkActive?.();
        return step.value;
      }
      if (performance.now() >= deadline) {
        await yieldAnalysis(checkActive);
        deadline = performance.now() + 8;
      }
    }
  } finally {
    steps.return?.();
  }
};
