import { freezeOwnedJsonTreeSnapshot } from "../immutableJson.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { expect, it } from "vitest";
import {
  changedEvidenceSubject,
  fileIdentity,
} from "../../../tests/fixtures/evidenceSubject.js";
import { metadataReportSubjectFormat } from "../apple/machoTargetSelection.js";
import { binaryMetadataArchitecture } from "../binaryMetadataArchitecture.js";
import { createEvidence } from "../evidence.js";
import type { RustBinary } from "../rust/rustBinary.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const report: RustBinary = {
  artifact: { path: "/artifacts/rust", sha256: "a".repeat(64), bytes: 512 },
  format: "elf",
  architecture: "amd64",
  bits: 64,
  byte_order: "little",
  auditable_metadata: {
    section_name: ".dep-v0",
    file_offset: 32,
    section_bytes: 64,
    compressed_bytes: 64,
    uncompressed_bytes: 128,
    format_version: null,
    packages: [
      {
        name: "root",
        version: "1",
        source: "local",
        kind: null,
        root: true,
        dependencies: [0],
        features: [],
      },
    ],
    root_package_index: 0,
    dependency_edges: [{ from_index: 0, to_index: 0 }],
    cyclic_dependency_indices: [0],
  },
  rustc_commit: null,
  limitations: [],
};
const parent = (value = structuredClone(report)): AnalysisViewParent => {
  const architecture = binaryMetadataArchitecture(value.architecture);
  const evidence = createEvidence(
    {
      path: value.artifact.path,
      sha256: value.artifact.sha256,
      format: metadataReportSubjectFormat(value),
      ...(architecture === undefined ? {} : { architecture }),
    },
    { id: "rust-auditable", name: "Rust reader", version: "1" },
    {
      operation: "inspect_rust_binary",
      parameters: { path: value.artifact.path },
      result: value,
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    subject: evidence.subject,
    normalizedResult: value,
    limitations: [],
  };
};

it("revalidates mutable and merely frozen Rust imports despite a claimed seal", () => {
  const mutable = structuredClone(report);
  const input = { ...parent(mutable), sealedResult: true };
  expect(projectAnalysisView(input, { kind: "summary" }).ok).toBe(true);
  Object.freeze(mutable);
  mutable.auditable_metadata!.dependency_edges[0]!.to_index = 99;
  expect(
    projectAnalysisView(input, {
      kind: "rust",
      collection: "edges",
      offset: 0,
      limit: 1,
    }).ok,
  ).toBe(false);
});

it("checks exact artifact identity and subject architecture for every Rust view", () => {
  for (const changed of [
    { format: "pe" as const },
    { architecture: "arm64" as const },
    { sha256: "b".repeat(64) },
  ]) {
    const source = parent();
    if (
      source.subject === undefined ||
      fileIdentity(source.subject).format !== "elf"
    )
      throw new Error("Missing ELF source");
    const input = {
      ...source,
      subject: changedEvidenceSubject(source.subject, changed),
    };
    expect(projectAnalysisView(input, { kind: "summary" }).ok).toBe(false);
    expect(
      projectAnalysisView(input, {
        kind: "rust",
        collection: "packages",
        offset: 0,
        limit: 1,
      }).ok,
    ).toBe(false);
  }
});

const withSectionName = (
  value: RustBinary,
  section_name: NonNullable<RustBinary["auditable_metadata"]>["section_name"],
): RustBinary => ({
  ...value,
  auditable_metadata:
    value.auditable_metadata === null
      ? null
      : { ...value.auditable_metadata, section_name },
});

it("refuses imported reports whose container facts contradict their format", () => {
  const wasm: RustBinary = {
    ...structuredClone(report),
    format: "wasm",
    architecture: "wasm",
    bits: null,
    byte_order: "little",
  };
  const accepted = projectAnalysisView(parent(wasm), { kind: "summary" });
  if (!accepted.ok || accepted.value.kind !== "summary")
    throw new Error("WebAssembly summary failed");
  expect(accepted.value.summary).toMatchObject({
    format: "wasm",
    architecture: "wasm",
    bits: null,
    byte_order: "little",
  });
  for (const value of [
    { ...wasm, architecture: "x86_64" },
    { ...wasm, byte_order: "big" as const },
    { ...wasm, bits: 32 as const },
    { ...structuredClone(report), architecture: "wasm" },
    withSectionName(wasm, "__DATA,.dep-v0"),
    withSectionName(structuredClone(report), "__DATA,.dep-v0"),
  ])
    expect(projectAnalysisView(parent(value), { kind: "summary" }).ok).toBe(
      false,
    );
});

it("bounds inherited warnings and retains cycle counts without walking a cyclic graph", () => {
  const input = { ...parent(), limitations: ["x".repeat(300_000)] };
  const result = projectAnalysisView(input, { kind: "summary" });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    summary: {
      format: "elf",
      bits: 64,
      auditable_metadata: {
        format_version: null,
        counts: { packages: 1, edges: 1, cyclic_packages: 1 },
      },
    },
    source_coverage: {
      embedded_records: "complete",
      runtime_dependencies: "unknown",
    },
  });
  expect(JSON.stringify(result.value).length).toBeLessThan(5000);
  expect(result.value.limitations.join(" ")).toContain(input.evidenceId);
});

it("pages matching original indices and omits dependency vectors unless selected", () => {
  const value = structuredClone(report);
  value.auditable_metadata!.packages.push({
    name: "other",
    version: "1",
    source: "local",
    kind: null,
    root: false,
    dependencies: [],
    features: [],
  });
  const source = {
    ...parent(value),
    normalizedResult: freezeOwnedJsonTreeSnapshot(value),
    sealedResult: true,
  };
  const packagePage = () =>
    ({ kind: "rust", collection: "packages", offset: 0, limit: 1 }) as const;
  const first = projectAnalysisView(source, packagePage());
  if (!first.ok || first.value.kind !== "rust")
    throw new Error("Rust page failed");
  expect(first.value.page.rows).toEqual([
    {
      index: 0,
      name: "root",
      version: "1",
      source: "local",
      kind: null,
      root: true,
    },
  ]);
  expect(first.value.coverage).toMatchObject({
    total: 2,
    examined: 1,
    exhausted: false,
    next_offset: 1,
  });
  const next = projectAnalysisView(source, {
    ...packagePage(),
    offset: 1,
    fields: [],
  });
  if (!next.ok || next.value.kind !== "rust")
    throw new Error("Rust continuation failed");
  expect(next.value.page.rows).toEqual([{ index: 1 }]);
  expect(next.value.coverage).toMatchObject({
    total: 2,
    examined: 1,
    exhausted: true,
    next_offset: null,
  });
  const edges = {
    kind: "rust",
    collection: "edges",
    offset: 0,
    limit: 1,
  } as const;
  expect(projectAnalysisView(source, edges)).toMatchObject({
    ok: true,
    value: {
      page: {
        collection: "edges",
        rows: [{ index: 0, from_index: 0, to_index: 0 }],
      },
      coverage: { total: 1, exhausted: true },
    },
  });
  for (const selection of [{ from_indices: [] }, { to_indices: [1] }])
    expect(
      projectAnalysisView(source, { ...edges, ...selection }),
    ).toMatchObject({
      ok: true,
      value: {
        page: { collection: "edges", rows: [] },
        coverage: { total: 0 },
      },
    });
  expect(
    projectAnalysisView(source, { ...packagePage(), versions: [] }),
  ).toMatchObject({
    ok: true,
    value: {
      page: { collection: "packages", rows: [] },
      coverage: { total: 0 },
    },
  });
});

it.each(["packages", "edges"] as const)(
  "reports decoded empty Rust %s as fully examined",
  (collection) => {
    const result = projectAnalysisView(
      parent({
        ...report,
        auditable_metadata: {
          ...report.auditable_metadata!,
          packages: [],
          root_package_index: null,
          dependency_edges: [],
          cyclic_dependency_indices: [],
        },
      }),
      { kind: "rust", collection, offset: 3, limit: 1 },
    );
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      page: { collection, rows: [] },
      source_coverage: { embedded_records: "complete" },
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

it("refuses Rust pages when the echoed filters alone exceed the byte budget", () => {
  const largeName = "é".repeat(600_000);
  for (const [source, names] of [
    [parent(), [largeName]],
    [parent(), ["root", largeName]],
    [parent({ ...report, auditable_metadata: null }), [largeName]],
  ] as const) {
    const result = projectAnalysisView(source, {
      kind: "rust",
      collection: "packages",
      names: [...names],
      offset: 0,
      limit: 1,
    });
    if (result.ok) throw new Error("Expected an oversized Rust page error");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        parent_evidence_id: source.evidenceId,
        collection: "packages",
        limit_bytes: ANALYSIS_VIEW_PAGE_BYTES,
      },
    });
  }
});

it("fits Rust packages and edges pages to the byte budget and delivers oversized rows alone", () => {
  const large = "é".repeat(40_000);
  const packages = Array.from({ length: 16 }, (_, index) => ({
    name: index === 0 ? "skip-crate" : `crate-${String(index)}-${large}`,
    version: "1.0.0",
    source: "crates.io",
    kind: null,
    root: index === 0,
    dependencies: [],
    features: [`feat-${String(index)}-${large}`],
  }));
  const largeReport: RustBinary = {
    ...report,
    artifact: { ...report.artifact, bytes: 10_000_000 },
    auditable_metadata: {
      ...report.auditable_metadata!,
      packages,
      dependency_edges: [],
      cyclic_dependency_indices: [],
    },
  };
  const source = {
    ...parent(largeReport),
    normalizedResult: freezeOwnedJsonTreeSnapshot(largeReport),
    sealedResult: true,
  };
  const readPackages = (
    offset: number,
    fields?: ("name" | "version" | "source" | "kind" | "root" | "features")[],
  ) => {
    const result = projectAnalysisView(source, {
      kind: "rust",
      collection: "packages",
      versions: ["1.0.0"],
      indices: Array.from({ length: 15 }, (_, index) => index + 1),
      ...(fields === undefined ? {} : { fields }),
      offset,
      limit: 15,
    });
    if (!result.ok || result.value.kind !== "rust")
      throw new Error("Expected Rust packages page");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const pages: ReturnType<typeof readPackages>[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page = readPackages(offset, ["name", "version", "features"]);
    pages.push(page);
    if (page.coverage.next_offset === null) {
      expect(page.coverage).toMatchObject({ total: 15, exhausted: true });
      break;
    }
    expect(page.page.rows.length).toBeGreaterThan(0);
    expect(page.coverage).toMatchObject({
      total: 15,
      next_offset: offset + page.page.rows.length,
      exhausted: false,
    });
    offset = page.coverage.next_offset;
  }
  expect(pages.length).toBeGreaterThanOrEqual(2);
  expect(
    pages.flatMap((page) => page.page.rows).map((row) => row.index),
  ).toEqual(Array.from({ length: 15 }, (_, index) => index + 1));

  // Selecting only small fields fits all 15 packages on one page.
  const compact = readPackages(0, ["version"]);
  expect(compact.page.rows).toHaveLength(15);
  expect(compact.coverage.next_offset).toBeNull();

  // Edges also enforce the view byte budget when requested with a large limit.
  const edgeCount = 30_000;
  const edgeTargets = Array.from(
    { length: edgeCount },
    (_, index) => (index % 15) + 1,
  );
  const edgePackages = Array.from({ length: 16 }, (_, index) => ({
    name: `pkg-${String(index)}`,
    version: "1.0.0",
    source: "crates.io",
    kind: null,
    root: index === 0,
    dependencies: index === 0 ? edgeTargets : [],
    features: [],
  }));
  const edgeReport: RustBinary = {
    ...report,
    auditable_metadata: {
      ...report.auditable_metadata!,
      packages: edgePackages,
      dependency_edges: edgeTargets.map((to_index) => ({
        from_index: 0,
        to_index,
      })),
      cyclic_dependency_indices: [],
    },
  };
  const edgeSource = {
    ...parent(edgeReport),
    normalizedResult: freezeOwnedJsonTreeSnapshot(edgeReport),
    sealedResult: true,
  };
  const edgeFirst = projectAnalysisView(edgeSource, {
    kind: "rust",
    collection: "edges",
    offset: 0,
    limit: edgeCount,
  });
  if (!edgeFirst.ok || edgeFirst.value.kind !== "rust")
    throw new Error("Expected Rust edges page");
  expect(
    Buffer.byteLength(JSON.stringify(edgeFirst.value)),
  ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(edgeFirst.value.page.rows.length).toBeLessThan(edgeCount);
  expect(edgeFirst.value.coverage).toMatchObject({
    total: edgeCount,
    next_offset: edgeFirst.value.page.rows.length,
    exhausted: false,
  });

  // A single package row exceeding 1 MiB delivers alone and resumes cleanly.
  const huge = "é".repeat(600_000);
  const mixedPackages = ["first", huge, "last"].map((name, index) => ({
    name,
    version: "1.0.0",
    source: "crates.io",
    kind: null,
    root: index === 0,
    dependencies: [],
    features: [],
  }));
  const mixedReport: RustBinary = {
    ...report,
    auditable_metadata: {
      ...report.auditable_metadata!,
      packages: mixedPackages,
      dependency_edges: [],
      cyclic_dependency_indices: [],
    },
  };
  const mixedSource = parent(mixedReport);
  const readMixed = (offset: number) => {
    const result = projectAnalysisView(mixedSource, {
      kind: "rust",
      collection: "packages",
      offset,
      limit: 3,
    });
    if (
      !result.ok ||
      result.value.kind !== "rust" ||
      result.value.page.collection !== "packages"
    )
      throw new Error("Expected mixed Rust packages page");
    return {
      ...result.value,
      page: result.value.page,
    };
  };
  const mixedFirst = readMixed(0);
  expect(mixedFirst.page.rows.map((row) => row.name)).toEqual(["first"]);
  expect(mixedFirst.coverage).toMatchObject({ total: 3, next_offset: 1 });
  const mixedLarge = readMixed(1);
  expect(mixedLarge.page.rows.map((row) => row.name)).toEqual([huge]);
  expect(mixedLarge.coverage).toMatchObject({ total: 3, next_offset: 2 });
  expect(Buffer.byteLength(JSON.stringify(mixedLarge))).toBeGreaterThan(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  const mixedLast = readMixed(2);
  expect(mixedLast.page.rows.map((row) => row.name)).toEqual(["last"]);
  expect(mixedLast.coverage).toMatchObject({ total: 3, next_offset: null });

  // Unavailable auditable_metadata still reports unavailable coverage.
  const unavailable = projectAnalysisView(
    parent({ ...report, auditable_metadata: null }),
    { kind: "rust", collection: "packages", offset: 0, limit: 10 },
  );
  if (!unavailable.ok || unavailable.value.kind !== "rust")
    throw new Error("Expected unavailable Rust page");
  expect(unavailable.value.coverage.status).toBe("unavailable");
});
