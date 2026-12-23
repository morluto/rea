import { expect, it } from "vitest";
import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import {
  inspectDesktopApplicationInputSchema,
  type DesktopApplication,
  type DesktopFile,
} from "../desktopApplication.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

const rootPath = "/fixtures/app";
const sha256 = "a".repeat(64);
const file = (index: number, issues: string[], prefix = ""): DesktopFile => {
  const path = `${prefix}file-${index}.dll`;
  return {
    file_id: `dsf_${index.toString(16).padStart(64, "0")}`,
    path,
    local_path: `${rootPath}/${path}`,
    kind: "file",
    bytes: 1,
    identity: null,
    read_status: "examined",
    ranges: [],
    facts: [],
    issues,
  };
};

const read = (
  files: DesktopFile[],
  offset: number,
  fields?: Array<keyof DesktopFile>,
) => {
  const { max_entries, max_probe_bytes } =
    inspectDesktopApplicationInputSchema.parse({ path: rootPath });
  const report: DesktopApplication = {
    root: {
      path: rootPath,
      canonical_path: rootPath,
      namespace_id: `dsr_${sha256}`,
      identity: { device: "1", inode: "2" },
      snapshot_sha256: sha256,
      identity_scope: "examined-metadata-and-read-ranges",
    },
    files,
    omissions: [],
    candidates: [],
    components: [],
    next_probes: [],
    deferred_probes: [],
    coverage: {
      status: "complete-within-scan",
      entries_examined: files.length,
      files_probed: files.length,
      bytes_read: files.length,
      symlinks_not_followed: 0,
      special_entries_omitted: 0,
      limits: { max_entries, max_probe_bytes },
    },
    limitations: [],
  };
  const result = projectAnalysisView(
    {
      evidenceId: `ev_${sha256}`,
      operation: "inspect_desktop_application",
      predicateType: "fixture",
      normalizedResult: report,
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
    file(index, index % 10 === 0 ? [] : ["Unsupported file header"], prefix),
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
  const large = file(1, ["!".repeat(ANALYSIS_VIEW_PAGE_BYTES + 1)]);
  const small = file(2, ["Unsupported file header"]);
  const files = [file(0, []), large, small];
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
