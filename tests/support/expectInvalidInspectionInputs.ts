import { expect, vi } from "vitest";
import type { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../src/domain/analysisErrorCore.js";
import { ok, type Result } from "../../src/domain/result.js";

export async function expectInvalidInspectionInputs<
  Report extends { artifact: { path: string } },
>(
  report: Report,
  relativePath: string,
  createService: (inspect: () => Promise<Result<Report, never>>) => {
    inspect(input: unknown): Promise<Result<unknown, AnalysisError>>;
  },
  nulPath?: string,
): Promise<void> {
  const inspect = vi.fn(() => Promise.resolve(ok(report)));
  const service = createService(inspect);
  const cases = [
    { input: { path: relativePath }, pathIssue: nulPath !== undefined },
    { input: { path: report.artifact.path, extra: true }, pathIssue: false },
  ];
  if (nulPath !== undefined)
    cases.push({ input: { path: nulPath }, pathIssue: true });
  for (const { input, pathIssue } of cases) {
    const result = await service.inspect(input);
    expect(result.ok).toBe(false);
    if (result.ok) continue;
    if (pathIssue)
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        issues: [{ path: ["path"] }],
      });
    else expect(result.error).toBeInstanceOf(AnalysisInputError);
  }
  expect(inspect).not.toHaveBeenCalled();
}
