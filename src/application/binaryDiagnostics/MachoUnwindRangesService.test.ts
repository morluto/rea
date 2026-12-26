import { expect, it } from "vitest";

import { MACHO_UNWIND_RANGES_PROVIDER } from "../../domain/investigationProviders.js";
import type { MachoUnwindRanges } from "../../domain/native/machoUnwindRanges.js";
import { ok } from "../../domain/result.js";
import { MachoUnwindRangesService } from "./MachoUnwindRangesService.js";
import {
  FIXTURE_PATH,
  FUNCTIONS_REPORT,
  PAGES_REPORT,
} from "./MachoUnwindRangesService.fixture.js";

const provided = (
  report: MachoUnwindRanges,
  raw: Readonly<Record<string, unknown>> = {},
) => {
  const accept = (value: MachoUnwindRanges) =>
    new MachoUnwindRangesService({
      identity: MACHO_UNWIND_RANGES_PROVIDER,
      inspect: () => Promise.resolve(ok(value)),
    }).inspect({ path: FIXTURE_PATH, ...raw });
  return { report, accept };
};

it("rejects a report whose counts, page or rows disagree", async () => {
  const { report, accept } = provided(FUNCTIONS_REPORT);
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
  const { report, accept } = provided(PAGES_REPORT, { kind: "pages" });
  expect((await accept(report)).ok).toBe(true);
  for (const pages of [
    [...report.pages].reverse(),
    report.pages.map((entry) => ({ ...entry, kind: "sentinel" as const })),
  ])
    expect((await accept({ ...report, pages })).ok).toBe(false);
});
