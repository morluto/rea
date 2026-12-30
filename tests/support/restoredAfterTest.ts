import { onTestFinished } from "vitest";

export const restoredAfterTest = <Spy extends { mockRestore(): void }>(
  spy: Spy,
): Spy => {
  onTestFinished(() => spy.mockRestore());
  return spy;
};
