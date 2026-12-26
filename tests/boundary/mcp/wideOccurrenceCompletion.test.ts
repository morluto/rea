import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { processTest } from "../../support/process/processFixture.js";

const fixture = fileURLToPath(
  new URL("../../fixtures/promptOccurrenceCompletion.ts", import.meta.url),
);

processTest.for([3, 130_000])(
  "completes an authenticated inventory with %i child occurrences on the server stack",
  async (count, { processes }) => {
    const result = await processes.run(process.execPath, [
      "--max-old-space-size=4096",
      "--import",
      "tsx",
      fixture,
      String(count),
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      values: Math.min(count + 1, 100),
      total: count + 1,
      hasMore: count + 1 > 100,
    });
  },
);

processTest.for([
  { phase: "a cached occurrence scan", mode: "cancel" },
  { phase: "the first inventory assembly", mode: "cancel-cold" },
])(
  "stops $phase on SDK cancellation and returns the exact page on retry",
  async ({ mode }, { processes }) => {
    const count = 2_048;
    const result = await processes.run(process.execPath, [
      "--import",
      "tsx",
      fixture,
      String(count),
      mode,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      values: 100,
      total: count + 1,
      hasMore: true,
    });
    expect(report.cancelled_after).toBeGreaterThan(0);
    expect(report.cancelled_after).toBeLessThan(count + 1);
  },
);
