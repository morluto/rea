import { expect, it } from "vitest";
import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import {
  inspectDesktopApplicationInputSchema,
  type DesktopApplication,
  type DesktopFile,
} from "../desktopApplication.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it("continues large desktop file inventories without losing file IDs", () => {
  const sha256 = "a".repeat(64);
  const path = "/fixtures/app";
  const prefix = Array.from({ length: 12 }, () => "d".repeat(170)).join("/");
  const files = Array.from({ length: 300 }, (_, index): DesktopFile => ({
    file_id: `dsf_${index.toString(16).padStart(64, "0")}`,
    path: `${prefix}/file-${index}.dll`,
    local_path: `${path}/${prefix}/file-${index}.dll`,
    kind: "file",
    bytes: 1,
    identity: null,
    read_status: "examined",
    ranges: [],
    facts: [],
    issues: index % 10 === 0 ? [] : ["Unsupported file header"],
  }));
  const { max_entries, max_probe_bytes } =
    inspectDesktopApplicationInputSchema.parse({ path });
  const report: DesktopApplication = {
    root: {
      path,
      canonical_path: path,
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
  const read = (offset: number) => {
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
      },
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "desktop-application")
      throw new Error("Expected a desktop file page");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
  const expected = files.filter((file) => file.issues.length > 0);
  expect([...first.items, ...last.items]).toEqual(expected);
  expect(last.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
});
