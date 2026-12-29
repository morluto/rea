import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { processTest } from "../../support/process/processFixture.js";

const fixture = fileURLToPath(
  new URL("../../fixtures/promptOccurrenceCompletion.ts", import.meta.url),
);

processTest(
  "completes an authenticated inventory with 130,000 child occurrences on the server stack",
  async ({ processes }) => {
    const count = 130_000;
    const result = await processes.run(process.execPath, [
      "--max-old-space-size=4096",
      "--import",
      "tsx",
      fixture,
      String(count),
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).control).toMatchObject({
      values: 100,
      total: count + 1,
      hasMore: true,
    });
  },
);

processTest(
  "completes a small inventory and retries cancelled cold assembly and cached scans",
  async ({ processes }) => {
    const small = 3;
    const count = 2_048;
    const result = await processes.run(process.execPath, [
      "--import",
      "tsx",
      fixture,
      String(small),
      String(count),
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    const { control, cancellation } = JSON.parse(result.stdout);
    expect(control).toMatchObject({
      values: small + 1,
      total: small + 1,
      hasMore: false,
    });
    for (const phase of ["cold", "cached"]) {
      const report = cancellation[phase];
      expect(report, phase).toMatchObject({
        phase,
        values: 100,
        total: count + 1,
        hasMore: true,
      });
      expect(report.cancelled_after, phase).toBeGreaterThan(0);
      expect(report.cancelled_after, phase).toBeLessThan(count + 1);
    }
  },
);
