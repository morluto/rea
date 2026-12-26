import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  inspectMachoUnwindRangesInputSchema,
  type MachoUnwindRanges,
} from "../../domain/native/machoUnwindRanges.js";
import { ok } from "../../domain/result.js";
import { arm64UnwindImage } from "../../native/apple/MachoUnwindRanges.fixture.js";
import { MachoUnwindRangesProvider } from "../../native/apple/MachoUnwindRangesProvider.js";
import { MachoUnwindRangesService } from "./MachoUnwindRangesService.js";

const provided = async (raw: Readonly<Record<string, unknown>> = {}) => {
  const path = join(
    await createTestTempDirectory("rea-macho-unwind-service-"),
    "program",
  );
  await writeFile(path, arm64UnwindImage());
  const provider = closedAfterTest(new MachoUnwindRangesProvider());
  const input = inspectMachoUnwindRangesInputSchema.parse({ path, ...raw });
  const report = await provider.inspect(input);
  if (!report.ok) throw report.error;
  const accept = (value: MachoUnwindRanges) =>
    new MachoUnwindRangesService({
      identity: provider.identity,
      inspect: () => Promise.resolve(ok(value)),
    }).inspect({ path, ...raw });
  return { report: report.value, accept };
};

it("rejects a report whose counts, page or rows disagree", async () => {
  const { report, accept } = await provided();
  expect((await accept(report)).ok).toBe(true);
  const { coverage, page, functions } = report;
  for (const inconsistent of [
    { ...report, coverage: { ...coverage, status: "partial" as const } },
    { ...report, coverage: { ...coverage, pages_with_issues: 1 } },
    { ...report, coverage: { ...coverage, total_pages: 5 } },
    { ...report, page: { ...page, total: page.total + 1 } },
    { ...report, page: { ...page, next_offset: 3 } },
    { ...report, functions: functions.slice(1) },
    {
      ...report,
      functions: functions.map((entry) => ({
        ...entry,
        dwarf_fde_offset: null,
      })),
    },
  ])
    expect((await accept(inconsistent)).ok).toBe(false);
});

it("rejects index rows that are misnumbered or have a second sentinel", async () => {
  const { report, accept } = await provided({ kind: "pages" });
  expect((await accept(report)).ok).toBe(true);
  for (const pages of [
    [...report.pages].reverse(),
    report.pages.map((entry) => ({ ...entry, kind: "sentinel" as const })),
  ])
    expect((await accept({ ...report, pages })).ok).toBe(false);
});
