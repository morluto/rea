import { expect, it } from "vitest";
import { createProgressReporter } from "./ProgressReporter.js";

it("keeps invalid totals out of progress state and output", async () => {
  const sent: number[] = [];
  const reporter = createProgressReporter(async (update) => {
    sent.push(update.sequence);
  });
  const update = { phase: "read", message: "reading", completed: 10 };
  for (const total of [NaN, Infinity, -Infinity]) {
    await expect(reporter.report({ ...update, total })).rejects.toThrow(
      TypeError,
    );
  }
  await reporter.report({ ...update, completed: 1, total: null });
  expect(sent).toEqual([1]);
  reporter.close();
});
