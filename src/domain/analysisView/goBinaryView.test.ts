import { freezeOwnedJsonTreeSnapshot } from "../immutableJson.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import {
  changedEvidenceSubject,
  fileIdentity,
} from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it } from "vitest";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { createEvidence } from "../evidence.js";
import type { GoBinary } from "../go/goBinary.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const report: GoBinary = {
  artifact: { path: "/artifacts/program", sha256: "a".repeat(64), bytes: 512 },
  format: "elf",
  architecture: "amd64",
  bits: 64,
  byte_order: "little",
  build_info: null,
  limitations: [],
};
const parent = (): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "elf",
      architecture: "x86_64",
    },
    {
      id: "go-build-info",
      name: "REA Go build-information reader",
      version: "1",
    },
    {
      operation: "inspect_go_binary",
      parameters: { path: report.artifact.path },
      result: report,
      confidence: "observed",
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    subject: evidence.subject,
    normalizedResult: structuredClone(report),
    limitations: [],
  };
};

it.each(["digest", "format"] as const)(
  "rejects a Go parent whose authenticated %s conflicts with its report",
  (field) => {
    const input = parent();
    if (input.subject === undefined || input.subject.identity.kind !== "file")
      throw new Error("Expected artifact subject");
    const subject = changedEvidenceSubject(
      input.subject,
      field === "digest" ? { sha256: "b".repeat(64) } : {},
    );
    const result = projectAnalysisView(
      {
        ...input,
        subject,
        ...(field === "format"
          ? { normalizedResult: { ...report, format: "pe" } }
          : {}),
      },
      { kind: "summary" },
    );
    expect(result.ok).toBe(false);
  },
);

it.each([
  ["386", "x86", true],
  ["x86", "x86", true],
  ["amd64", "x86_64", true],
  ["x86_64", "x86_64", true],
  ["arm64", "arm64", true],
  ["future-cpu", null, true],
  ["", null, true],
  ["amd64", null, false],
  ["future-cpu", "arm64", false],
] as const)(
  "checks report architecture %j against subject %j for every Go view",
  (architecture, subjectArchitecture, accepted) => {
    const input = parent();
    if (
      input.subject === undefined ||
      fileIdentity(input.subject).format !== "elf"
    )
      throw new Error("Expected ELF subject");
    const subject = changedEvidenceSubject(input.subject, {
      architecture: subjectArchitecture,
    });
    const normalizedResult = { ...report, architecture };
    for (const view of [
      { kind: "summary" },
      { kind: "go", collection: "dependencies", offset: 0, limit: 64 },
    ] as const) {
      const result = projectAnalysisView(
        { ...input, subject, normalizedResult },
        view,
      );
      expect(result.ok).toBe(accepted);
      if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisInputError);
    }
  },
);

it("revalidates the parent subject after immutable Go report facts have been cached", () => {
  const input = {
    ...parent(),
    normalizedResult: freezeOwnedJsonTreeSnapshot(structuredClone(report)),
    sealedResult: true,
  };
  expect(projectAnalysisView(input, { kind: "summary" }).ok).toBe(true);
  if (input.subject === undefined || input.subject.identity.kind !== "file")
    throw new Error("Expected artifact subject");
  expect(
    projectAnalysisView(
      {
        ...input,
        subject: changedEvidenceSubject(input.subject, {
          sha256: "b".repeat(64),
        }),
      },
      { kind: "summary" },
    ).ok,
  ).toBe(false);
});

const buildInfo = (
  names: readonly string[],
): NonNullable<GoBinary["build_info"]> => ({
  header_offset: 0,
  encoding: "inline",
  go_version: null,
  go_version_bytes_base64: "",
  module_text: null,
  module_bytes_base64: "",
  version_location: { offset: 32, bytes: 0 },
  module_location: { offset: 32, bytes: 0 },
  module: {
    path: null,
    main: null,
    dependencies: names.map((path) => ({
      path,
      version: "v1.0.0",
      sum: null,
      replacement: null,
    })),
    settings: names.map((key) => ({ key, value: "value" })),
    unparsed_lines: [],
    unparsed_line_bytes_base64: [],
    complete: true,
  },
});

it.each(["dependencies", "settings"] as const)(
  "reports decoded empty Go %s as fully examined",
  (collection) => {
    const result = projectAnalysisView(
      {
        ...parent(),
        normalizedResult: {
          ...report,
          build_info: buildInfo([]),
        },
      },
      { kind: "go", collection, offset: 3, limit: 1 },
    );
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      page: { collection, rows: [] },
      source_coverage: { build_info_available: true },
    });
    expect(result.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    });
  },
);

const indexedNames = ["keep-0", "drop-1", "keep-2", "keep-3", "keep-4"];
const indexedReport: GoBinary = {
  ...report,
  build_info: buildInfo(indexedNames),
  string_literals: {
    evidence_kind: "inferred",
    items: indexedNames.map((value, index) => ({
      value,
      location: { offset: 256 + index * 16, bytes: Buffer.byteLength(value) },
      first_header_offset: 64 + index * 16,
      reference_count: 1,
    })),
    discovered_count: indexedNames.length,
    aggregate_bytes: Buffer.byteLength(indexedNames.join("")),
    max_items: indexedNames.length,
    truncated: false,
  },
};

const selectedNames = indexedNames.filter((name) => name.startsWith("keep-"));

it("preserves uncertainty when older Go Evidence omits the truncation reason", () => {
  const literals = indexedReport.string_literals;
  if (literals === undefined) throw new Error("Expected string literals");
  const result = projectAnalysisView(
    {
      ...parent(),
      normalizedResult: {
        ...indexedReport,
        string_literals: { ...literals, truncated: true },
      },
    },
    { kind: "summary" },
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      source_coverage: { string_literals: "truncated" },
      unknowns: expect.arrayContaining([
        "Go string literals were truncated. The retained Evidence does not record which limits were reached.",
      ]),
    },
  });
});

it.each([
  { collection: "dependencies", paths: selectedNames },
  { collection: "settings", keys: selectedNames },
  { collection: "string_literals", contains: "keep-" },
  { collection: "string_literals", values: selectedNames },
] as const)(
  "pages filtered and unfiltered $collection rows in source order",
  (filter) => {
    const input = {
      ...parent(),
      normalizedResult: freezeOwnedJsonTreeSnapshot(
        structuredClone(indexedReport),
      ),
      sealedResult: true,
    };
    const result = projectAnalysisView(input, {
      kind: "go",
      indices: [3, 90, 0, 2, 1, 3],
      offset: 1,
      limit: 1,
      ...filter,
    });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      page: {
        collection: filter.collection,
        rows: [{ index: 2 }],
      },
      coverage: {
        status: "page",
        examined: 1,
        total: 3,
        next_offset: 2,
        exhausted: false,
      },
    });

    const unfiltered = projectAnalysisView(input, {
      kind: "go",
      collection: filter.collection,
      fields: [],
      offset: 3,
      limit: 1,
    });
    if (!unfiltered.ok || unfiltered.value.kind !== "go")
      throw new Error("Expected an unfiltered Go page");
    expect(unfiltered.value.page.collection).toBe(filter.collection);
    expect(unfiltered.value.page.rows).toEqual([{ index: 3 }]);
    expect(unfiltered.value.coverage).toMatchObject({
      total: 5,
      next_offset: 4,
      exhausted: false,
    });
  },
);

it("fits Go string_literals pages to the byte budget, respects fields, and delivers oversized rows alone", () => {
  const large = "é".repeat(40_000);
  const literalRows = Array.from({ length: 16 }, (_, index) => {
    const value = `${index === 0 ? "skip" : "keep"}:${String(index)}:${large}`;
    return {
      value,
      location: { offset: 256 + index * 16, bytes: Buffer.byteLength(value) },
      first_header_offset: 64 + index * 16,
      reference_count: 1,
    };
  });
  const sourceReport: GoBinary = {
    ...report,
    artifact: { ...report.artifact, bytes: 10_000_000 },
    string_literals: {
      evidence_kind: "inferred",
      items: literalRows,
      discovered_count: literalRows.length,
      aggregate_bytes: literalRows.reduce(
        (total, item) => total + item.location.bytes,
        0,
      ),
      max_items: literalRows.length,
      truncated: false,
    },
  };
  const evidence = createEvidence(
    {
      path: sourceReport.artifact.path,
      sha256: sourceReport.artifact.sha256,
      format: "elf",
      architecture: "x86_64",
    },
    {
      id: "go-build-info",
      name: "REA Go build-information reader",
      version: "1",
    },
    {
      operation: "inspect_go_binary",
      parameters: { path: sourceReport.artifact.path },
      result: sourceReport,
      confidence: "observed",
    },
  );
  const input: AnalysisViewParent = {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    subject: evidence.subject,
    normalizedResult: freezeOwnedJsonTreeSnapshot(sourceReport),
    sealedResult: true,
    limitations: [],
  };
  const readPage = (
    offset: number,
    fields?: (
      | "value"
      | "location"
      | "first_header_offset"
      | "reference_count"
    )[],
  ) => {
    const result = projectAnalysisView(input, {
      kind: "go",
      collection: "string_literals",
      contains: "keep:",
      ...(fields === undefined ? {} : { fields }),
      offset,
      limit: 15,
    });
    if (!result.ok || result.value.kind !== "go")
      throw new Error("Expected Go string_literals page");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = readPage(0);
  expect(first.page.rows.length).toBeGreaterThan(0);
  expect(first.page.rows.length).toBeLessThan(15);
  expect(first.coverage).toMatchObject({
    total: 15,
    next_offset: first.page.rows.length,
    exhausted: false,
  });
  const second = readPage(first.coverage.next_offset!);
  expect(second.coverage).toMatchObject({
    total: 15,
    next_offset: null,
    exhausted: true,
  });
  expect(
    [...first.page.rows, ...second.page.rows].map((row) => row.index),
  ).toEqual(Array.from({ length: 15 }, (_, index) => index + 1));

  const compact = readPage(0, ["reference_count"]);
  expect(compact.page.rows).toHaveLength(15);
  expect(compact.coverage.next_offset).toBeNull();

  const huge = "é".repeat(600_000);
  const mixedValues = ["first", huge, "last"];
  const mixedItems = mixedValues.map((value, index) => ({
    value,
    location: { offset: 256 + index * 16, bytes: Buffer.byteLength(value) },
    first_header_offset: 64 + index * 16,
    reference_count: 1,
  }));
  const mixedReport: GoBinary = {
    ...sourceReport,
    string_literals: {
      evidence_kind: "inferred",
      items: mixedItems,
      discovered_count: mixedItems.length,
      aggregate_bytes: mixedItems.reduce(
        (total, item) => total + item.location.bytes,
        0,
      ),
      max_items: mixedItems.length,
      truncated: false,
    },
  };
  const mixedEvidence = createEvidence(
    {
      path: mixedReport.artifact.path,
      sha256: mixedReport.artifact.sha256,
      format: "elf",
      architecture: "x86_64",
    },
    {
      id: "go-build-info",
      name: "REA Go build-information reader",
      version: "1",
    },
    {
      operation: "inspect_go_binary",
      parameters: { path: mixedReport.artifact.path },
      result: mixedReport,
      confidence: "observed",
    },
  );
  const mixedInput: AnalysisViewParent = {
    predicateType: mixedEvidence.predicate_type,
    evidenceId: mixedEvidence.evidence_id,
    operation: mixedEvidence.operation,
    subject: mixedEvidence.subject,
    normalizedResult: freezeOwnedJsonTreeSnapshot(mixedReport),
    sealedResult: true,
    limitations: [],
  };
  const readMixed = (offset: number) => {
    const result = projectAnalysisView(mixedInput, {
      kind: "go",
      collection: "string_literals",
      offset,
      limit: 3,
    });
    if (
      !result.ok ||
      result.value.kind !== "go" ||
      result.value.page.collection !== "string_literals"
    )
      throw new Error("Expected Go string_literals page");
    return {
      ...result.value,
      page: result.value.page,
    };
  };
  const mixedFirst = readMixed(0);
  expect(mixedFirst.page.rows.map((row) => row.value)).toEqual(["first"]);
  expect(mixedFirst.coverage).toMatchObject({ total: 3, next_offset: 1 });
  const mixedLarge = readMixed(1);
  expect(mixedLarge.page.rows.map((row) => row.value)).toEqual([huge]);
  expect(mixedLarge.coverage).toMatchObject({ total: 3, next_offset: 2 });
  expect(Buffer.byteLength(JSON.stringify(mixedLarge))).toBeGreaterThan(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  const mixedLast = readMixed(2);
  expect(mixedLast.page.rows.map((row) => row.value)).toEqual(["last"]);
  expect(mixedLast.coverage).toMatchObject({ total: 3, next_offset: null });

  const unavailable = projectAnalysisView(input, {
    kind: "go",
    collection: "dependencies",
    offset: 0,
    limit: 10,
  });
  if (!unavailable.ok || unavailable.value.kind !== "go")
    throw new Error("Expected unavailable Go page");
  expect(unavailable.value.coverage.status).toBe("unavailable");
});

it.each(["unavailable", "no-match", "single-match"] as const)(
  "refuses Go pages when echoed filters exceed the byte budget: %s",
  (scenario) => {
    const oversized = "x".repeat(1_100_000);
    const info =
      scenario === "unavailable"
        ? null
        : buildInfo([scenario === "single-match" ? oversized : "other"]);
    const result = projectAnalysisView(
      { ...parent(), normalizedResult: { ...report, build_info: info } },
      {
        kind: "go",
        collection: "dependencies",
        paths: [oversized],
        offset: 0,
        limit: 1,
      },
    );
    if (result.ok) throw new Error("Expected an oversized Go page error");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        parent_evidence_id: parent().evidenceId,
        collection: "dependencies",
        limit_bytes: ANALYSIS_VIEW_PAGE_BYTES,
      },
    });
  },
);
