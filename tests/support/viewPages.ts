import { expect } from "vitest";
import { z } from "zod";

import { ANALYSIS_VIEW_PAGE_BYTES } from "../../src/domain/analysisView/analysisViewErrors.js";
import type { AnalysisViewParent } from "../../src/domain/analysisView/analysisViewParent.js";
import type { AnalysisViewResult } from "../../src/domain/analysisView/analysisViewResult.js";
import { projectView } from "../fixtures/projectAnalysisView.js";

export type ViewPage<Kind extends AnalysisViewResult["kind"]> = Extract<
  AnalysisViewResult,
  { kind: Kind }
>;

const PAGED_ROW_BYTES = [
  1,
  ANALYSIS_VIEW_PAGE_BYTES + 100_000,
  1,
  ...Array<number>(16).fill(150_000),
];

export const PAGED_TEXTS: readonly string[] = PAGED_ROW_BYTES.map(
  (bytes, index) => `${String(index).padStart(2, "0")}${"x".repeat(bytes)}`,
);

const pageCoverageSchema = z.object({
  coverage: z.object({
    total: z.number(),
    next_offset: z.number().nullable(),
  }),
});

export const collectViewPages = <Row>() => {
  const rows: Row[] = [];
  const sizes: number[] = [];
  let oversized = 0;
  let total: number | undefined;
  return {
    add(page: object, pageRows: readonly Row[]): number | null {
      expect(pageRows.length).toBeGreaterThan(0);
      if (Buffer.byteLength(JSON.stringify(page)) > ANALYSIS_VIEW_PAGE_BYTES) {
        expect(pageRows).toHaveLength(1);
        oversized += 1;
      }
      rows.push(...pageRows);
      sizes.push(pageRows.length);
      const { coverage } = pageCoverageSchema.parse(page);
      total ??= coverage.total;
      expect(coverage.total).toBe(total);
      if (coverage.next_offset !== null)
        expect(coverage.next_offset).toBe(rows.length);
      return coverage.next_offset;
    },
    finish(): Row[] {
      expect(rows.length).toBe(total);
      expect(oversized).toBe(1);
      expect(sizes.length).toBeGreaterThan(2);
      expect(Math.max(...sizes)).toBeGreaterThan(1);
      return rows;
    },
  };
};

export const viewPageRows = (page: unknown, path: string): unknown[] =>
  z
    .array(z.unknown())
    .parse(
      path
        .split(".")
        .reduce<unknown>(
          (value, key) => z.record(z.string(), z.unknown()).parse(value)[key],
          page,
        ),
    );

export const readProjectedPages = (
  parent: AnalysisViewParent,
  view: Readonly<Record<string, unknown>>,
  rowsAt: string | ((page: AnalysisViewResult) => readonly unknown[]),
): unknown[] => {
  const pages = collectViewPages<unknown>();
  let offset: number | null = 0;
  while (offset !== null) {
    const page = projectView(parent, { ...view, offset, limit: 64 });
    offset = pages.add(
      page,
      typeof rowsAt === "string" ? viewPageRows(page, rowsAt) : rowsAt(page),
    );
  }
  return pages.finish();
};
