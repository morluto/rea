export const completeSteps = <Value>(
  steps: Iterator<unknown, Value, void>,
): Value => {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
};
