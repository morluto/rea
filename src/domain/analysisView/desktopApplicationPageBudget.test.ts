import { expect, it } from "vitest";
import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import {
  desktopFile,
  desktopFilesReport,
} from "../../../tests/fixtures/desktopFilesReport.js";
import type { DesktopFile } from "../desktopApplication.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

const read = (
  files: DesktopFile[],
  offset: number,
  fields?: Array<keyof DesktopFile>,
) => {
  const result = projectAnalysisView(
    {
      evidenceId: `ev_${"a".repeat(64)}`,
      operation: "inspect_desktop_application",
      predicateType: "fixture",
      normalizedResult: desktopFilesReport(files),
      subject: UNKNOWN_EVIDENCE_SUBJECT,
      limitations: [],
    },
    {
      kind: "desktop-application",
      collection: "files",
      has_issues: true,
      offset,
      limit: files.length,
      ...(fields === undefined ? {} : { fields }),
    },
  );
  if (!result.ok) throw result.error;
  if (result.value.kind !== "desktop-application")
    throw new Error("Expected a desktop file page");
  return result.value;
};

it("continues large desktop file inventories without losing file IDs", () => {
  const prefix =
    Array.from({ length: 12 }, () => "d".repeat(170)).join("/") + "/";
  const files = Array.from({ length: 300 }, (_, index) =>
    desktopFile(
      index,
      index % 10 === 0 ? [] : ["Unsupported file header"],
      prefix,
    ),
  );
  const first = read(files, 0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(files, next);
  for (const page of [first, last])
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  const expected = files.filter((entry) => entry.issues.length > 0);
  expect([...first.items, ...last.items]).toEqual(expected);
  expect(last.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
});

it("retains an oversized matching file and continues after it", () => {
  const large = desktopFile(1, ["!".repeat(ANALYSIS_VIEW_PAGE_BYTES + 1)]);
  const small = desktopFile(2, ["Unsupported file header"]);
  const files = [desktopFile(0, []), large, small];
  const first = read(files, 0);
  expect(first.items).toEqual([large]);
  expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const last = read(files, 1);
  expect(last.items).toEqual([small]);
  expect(last.coverage).toMatchObject({ total: 2, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(last))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  const projected = read(files, 0, ["path"]);
  expect(projected.items).toEqual(
    [large, small].map(({ file_id, path }) => ({ file_id, path })),
  );
  expect(projected.coverage).toMatchObject({ total: 2, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
});
