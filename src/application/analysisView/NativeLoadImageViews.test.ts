import { expect, it } from "vitest";
import { createEvidence } from "../../domain/evidence.js";
import { inspectAnalysisViewInputSchema } from "../../domain/analysisView/analysisViewRequest.js";
import { analysisViewResultSchema } from "../../domain/analysisView/analysisViewResult.js";
import { projectNativeLoadImageView } from "../../domain/analysisView/nativeLoadImageView.js";
import { selectViewRows } from "../../domain/analysisView/selectViewRows.js";
import type { NativeLoadImage } from "../../domain/native/nativeLoadImage.js";
import {
  nativeDosLoadImageFixture,
  nativeLoadImageObservationFixture,
} from "../../../tests/fixtures/nativeLoadImage.js";
import { inspectAnalysisView } from "./AnalysisViewService.js";

const source = (): Extract<NativeLoadImage, { status: "unsupported" }> => ({
  status: "unsupported",
  reason:
    "ELF load observations have no independent verification in this fixture.",
  observations: {
    ...nativeLoadImageObservationFixture(),
    executable_format: "Executable and Linking Format (ELF)",
    relocations: [
      {
        address: "ram:0x0010",
        segment: null,
        offset: null,
        status: "APPLIED",
        type: 8,
        symbol: null,
        values: [16],
        original_bytes_hex: "0000",
        memory_bytes_hex: "1000",
      },
      {
        address: "ram:0x0010",
        segment: null,
        offset: null,
        status: "UNSUPPORTED",
        type: 9,
        symbol: null,
        values: [],
        original_bytes_hex: null,
        memory_bytes_hex: null,
      },
    ],
  },
  limitations: [
    "Load observations do not establish runtime relocation behavior.",
  ],
});
const evidence = (report: NativeLoadImage) =>
  createEvidence(
    { path: "/selected/fixture", sha256: "a".repeat(64), format: "elf" },
    { id: "ghidra", name: "Ghidra", version: "12.1.4" },
    {
      operation: "inspect_native_load_image",
      parameters: {},
      result: report,
      limitations: ["Provider observation remains historical."],
    },
    { immutable: true },
  );
const view = async (report: NativeLoadImage, request: unknown) => {
  const result = await inspectAnalysisView({
    source: { kind: "inline", evidence: evidence(report) },
    view: request,
  });
  if (!result.ok) throw result.error;
  return analysisViewResultSchema.parse(result.value.normalized_result);
};

it("pages recorded and absent relocation symbols", async () => {
  const report = source();
  report.observations.relocations[0]!.symbol = "external_symbol";
  report.observations.relocations[1]!.symbol = null;
  const request = { kind: "native-load-image", collection: "relocations" };
  const current = await view(report, request);
  if (current.kind !== "native-load-image") throw new Error("Expected page");
  if (current.items.collection !== "relocations")
    throw new Error("Expected relocations");
  expect(current.items.rows).toMatchObject([
    { record: { symbol: "external_symbol" } },
    { record: { symbol: null } },
  ]);

  report.observations.relocations[1]!.symbol = "";
  const emptyName = await view(report, request);
  if (emptyName.kind !== "native-load-image") throw new Error("Expected page");
  if (emptyName.items.collection !== "relocations")
    throw new Error("Expected relocations");
  expect(emptyName.items.rows?.[1]?.record).toMatchObject({ symbol: "" });

  delete (report.observations.relocations[0] as { symbol?: unknown }).symbol;
  await expect(view(report, request)).rejects.toMatchObject({
    _tag: "AnalysisInputError",
  });
});

it("summarizes measured ELF facts without upgrading unsupported verification", async () => {
  const report = source();
  const parent = evidence(report);
  const summary = await view(report, { kind: "summary" });
  expect(summary).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    parent_operation: "inspect_native_load_image",
    source_provider: parent.provider,
    source_analysis_profile_digest: null,
    source_parameters: {},
    artifact: { path: "/selected/fixture", sha256: "a".repeat(64) },
    summary: {
      verification: { status: "unsupported", reason: report.reason },
      observation: {
        executable_format: "Executable and Linking Format (ELF)",
      },
      counts: {
        relocations: 2,
        checks: null,
        sections: null,
        metadata_recovery: null,
      },
    },
    limitations: expect.arrayContaining([
      ...report.limitations,
      "Provider observation remains historical.",
    ]),
    unknowns: expect.arrayContaining([report.reason]),
  });
  expect(JSON.stringify(summary)).not.toContain("memory_bytes_hex");
});

it("preserves same-address alternatives, padding, nulls and byte facts over pages", async () => {
  const report = source();
  const records = [];
  for (let offset = 0; offset < 2; offset++) {
    const page = await view(report, {
      kind: "native-load-image",
      collection: "relocations",
      fields: [
        "address",
        "segment",
        "offset",
        "status",
        "type",
        "symbol",
        "values",
        "original_bytes_hex",
        "memory_bytes_hex",
      ],
      offset,
      limit: 1,
    });
    if (page.kind !== "native-load-image") throw new Error("Expected page");
    expect(page.verification_status).toBe("unsupported");
    expect(
      analysisViewResultSchema.safeParse({
        ...page,
        items: {
          ...page.items,
          rows: null,
        },
      }).success,
    ).toBe(false);
    expect(page.items.rows?.[0]?.source_index).toBe(offset);
    expect(page.coverage).toMatchObject({
      total: 2,
      next_offset: offset === 0 ? 1 : null,
      exhausted: offset === 1,
    });
    records.push(...(page.items.rows ?? []).map((row) => row.record));
  }
  expect(records).toEqual(report.observations.relocations);
});

it("filters indices before paging and projects only selected fields", async () => {
  const page = await view(source(), {
    kind: "native-load-image",
    collection: "relocations",
    indices: [1, 400, 0, 1],
    offset: 1,
    fields: ["address", "status", "status"],
    limit: 1,
  });
  expect(page).toMatchObject({
    items: {
      collection: "relocations",
      rows: [
        {
          source_index: 1,
          record: { address: "ram:0x0010", status: "UNSUPPORTED" },
        },
      ],
    },
    coverage: { examined: 1, total: 2, next_offset: null, exhausted: true },
  });
  if (page.kind !== "native-load-image") throw new Error("Expected page");
  expect(page.items.rows?.[0]?.record).toEqual({
    address: "ram:0x0010",
    status: "UNSUPPORTED",
  });
});

it.each(["checks", "sections"])(
  "keeps unrecorded or inapplicable %s null rather than inventing empty observations",
  async (collection) => {
    expect(
      await view(source(), { kind: "native-load-image", collection }),
    ).toMatchObject({
      items: { collection, rows: null },
      coverage: {
        status: "unavailable",
        examined: 0,
        total: null,
        next_offset: null,
        exhausted: false,
      },
      unknowns: expect.arrayContaining([
        "Null collection counts or rows mean not recorded or not applicable, not observed absence.",
      ]),
    });
  },
);

it("distinguishes an explicitly recorded empty metadata collection and exhausted selection", async () => {
  const report = source();
  report.observations.metadata_recovery = [];
  expect(await view(report, { kind: "summary" })).toMatchObject({
    summary: { counts: { metadata_recovery: 0 } },
  });
  for (const request of [
    { collection: "entry_context" },
    { collection: "relocations", indices: [] },
    { collection: "relocations", offset: 400 },
  ])
    expect(
      await view(report, { kind: "native-load-image", ...request }),
    ).toMatchObject({
      items: { rows: [] },
      coverage: { status: "empty", exhausted: true, next_offset: null },
    });
});

it("preserves recorded DOS verification details and ordered mismatch checks", async () => {
  const report = nativeDosLoadImageFixture();
  const summary = await view(report, { kind: "summary" });
  expect(summary).toMatchObject({
    summary: {
      verification: {
        status: "verified",
        format: "dos-mz",
        target_sha256: report.target_sha256,
      },
      counts: { checks: report.checks.length },
    },
  });
  const mismatch = {
    ...report,
    status: "mismatch" as const,
    checks: [
      {
        ...report.checks[0]!,
        matched: false,
        expected: { original: 1 },
        observed: null,
      },
    ],
  };
  expect(
    await view(mismatch, {
      kind: "native-load-image",
      collection: "checks",
      fields: [
        "name",
        "matched",
        "expected",
        "observed",
        "file_offset",
        "address",
      ],
    }),
  ).toMatchObject({
    items: { rows: [{ source_index: 0, record: mismatch.checks[0] }] },
  });
  expect(await view(mismatch, { kind: "summary" })).toMatchObject({
    summary: { verification: { status: "mismatch" } },
  });
});

it("keeps byte and potentially large comparison payloads opt-in while retaining full source facts", async () => {
  const relocations = await view(source(), {
    kind: "native-load-image",
    collection: "relocations",
  });
  if (relocations.kind !== "native-load-image")
    throw new Error("Expected page");
  expect(relocations.items.rows?.[0]?.record).toEqual({
    address: "ram:0x0010",
    segment: null,
    offset: null,
    status: "APPLIED",
    type: 8,
    symbol: null,
    values: [16],
  });
  const report = nativeDosLoadImageFixture();
  const body = { complete_comparison: "retained proof body".repeat(128) };
  report.checks[0]!.expected = body;
  const checks = await view(report, {
    kind: "native-load-image",
    collection: "checks",
  });
  if (checks.kind !== "native-load-image") throw new Error("Expected page");
  expect(checks.items.rows?.[0]?.record).toEqual({
    name: "original_file_sha256",
    matched: true,
    file_offset: null,
    address: null,
  });
  expect(
    await view(report, {
      kind: "native-load-image",
      collection: "checks",
      fields: ["expected"],
    }),
  ).toMatchObject({
    items: { rows: [{ source_index: 0, record: { expected: body } }] },
  });
  expect(report.checks[0]!.expected).toEqual(body);
});

it("rejects collection-inapplicable fields and malformed sibling facts even for an empty selection", async () => {
  expect(
    inspectAnalysisViewInputSchema.safeParse({
      source: { kind: "inline", evidence: evidence(source()) },
      view: {
        kind: "native-load-image",
        collection: "entry_points",
        fields: ["original_bytes_hex"],
      },
    }).success,
  ).toBe(false);
  const report = source();
  const parent = {
    predicateType: "rea.analysis",
    evidenceId: "ev_" + "b".repeat(64),
    operation: "inspect_native_load_image",
    normalizedResult: report,
    limitations: [],
  };
  const request = {
    kind: "native-load-image" as const,
    collection: "relocations" as const,
    indices: [],
    offset: 0,
    limit: 1,
  };
  expect(projectNativeLoadImageView(parent, request).ok).toBe(true);
  Reflect.set(report.observations.relocations[1]!, "status", "");
  expect(projectNativeLoadImageView(parent, request).ok).toBe(false);
});

it("keeps the segments identity facts in a summary and pages its checks", async () => {
  const observations = nativeLoadImageObservationFixture();
  const report: NativeLoadImage = {
    status: "verified",
    layout: "segments",
    version: 1,
    format: "raw-binary",
    target_sha256: "a".repeat(64),
    architecture: "arm",
    architecture_variant: "armv7-m",
    language_id: "ARM:LE:32:Cortex",
    compiler_spec_id: "default",
    file_bytes: 512,
    segments: [
      {
        name: "image",
        address: "0x8000000",
        size: 512,
        backing: { kind: "source-range", source: 0, offset: 0 },
      },
    ],
    entries: [
      {
        address: "0x80001c4",
        isa_mode: "thumb",
        role: "reset",
        basis: "vector-table",
      },
    ],
    vector_table: {
      address: "0x8000000",
      initial_stack_pointer: "0x20005000",
      reset_vector: "0x080001c5",
    },
    observations,
    checks: [
      {
        name: "entry_context.TMode",
        matched: true,
        expected: "0x1",
        observed: "0x1",
        file_offset: null,
        address: null,
      },
    ],
    limitations: ["The file is the only segment."],
  };
  const summary = await view(report, { kind: "summary" });
  expect(summary).toMatchObject({
    summary: {
      verification: {
        status: "verified",
        layout: "segments",
        version: 1,
        segments: report.segments,
        entries: report.entries,
        vector_table: report.vector_table,
      },
      counts: { checks: 1 },
    },
  });
  expect(
    await view(report, {
      kind: "native-load-image",
      collection: "checks",
    }),
  ).toMatchObject({
    items: { collection: "checks", rows: [{ source_index: 0 }] },
  });
});

const withoutFour = (value: number, index: number) =>
  value === index && index !== 4;

it.each([
  ["Set", new Set([4, 1, 8, 2, -1]), undefined, [2], [2], 3],
  ["ordered array", [4, 1, 3], undefined, [1], [1], 3],
  ["filtered array", [4, 1, 3], withoutFour, [3], [4, 1, 3], 2],
  ["empty array", [], withoutFour, [], [], 0],
] as const)(
  "pages a %s using source indices and preserves the matching total",
  (_label, indices, matches, selected, expectedReads, total) => {
    const reads: number[] = [];
    const rows = [0, 1, 2, 3, 4];
    for (const index of rows.slice())
      Object.defineProperty(rows, index, {
        get: () => {
          reads.push(index);
          return index;
        },
      });
    const page = selectViewRows(
      rows,
      { offset: 1, limit: 1 },
      matches,
      (value, source_index) => ({ value, source_index }),
      indices,
    );
    expect(page).toEqual({
      rows: selected.map((index) => ({ value: index, source_index: index })),
      total,
    });
    expect(reads).toEqual(expectedReads);
  },
);

it("retains the chosen ESP slot in a summary and its dump offsets in paged regions", async () => {
  const report: NativeLoadImage = {
    status: "verified",
    format: "esp-app-program",
    architecture: "riscv",
    language_id: "RISCV:LE:32:default",
    compiler_spec_id: "gcc",
    target_sha256: "a".repeat(64),
    app: {
      manifest_id: `agm_${"b".repeat(64)}`,
      root_sha256: "a".repeat(64),
      occurrence_id: `occ_${"c".repeat(64)}`,
      logical_path: "partitions/factory.bin",
      slot_sha256: "d".repeat(64),
      flash_offset: 0x1000,
      table_address: 0x8000,
      slot_offset: 0xf000,
      slot_length: 0x20000,
      partition_size: 0x20000,
      image_end: 0x50,
      layout_limitations: [],
      image_limitations: [],
      chip: { target: "esp32c3", isa: "riscv", source: "ESP-IDF v6.1" },
    },
    entry: { address: "0x40380000", file_offset: 0xf020 },
    regions: [
      {
        address: "0x40380000",
        size: 8,
        sha256: "e".repeat(64),
        backing: {
          kind: "esp-app-segment",
          index: 0,
          classification: "loaded",
          app_offset: 32,
          dump_offset: 0xf020,
          flash_address: 0x10020,
        },
      },
    ],
    observations: nativeLoadImageObservationFixture(),
    checks: [],
    limitations: [],
  };
  expect(await view(report, { kind: "summary" })).toMatchObject({
    summary: {
      verification: { app: report.app, entry: report.entry },
      counts: { regions: 1 },
    },
  });
  const page = await view(report, {
    kind: "native-load-image",
    collection: "regions",
    fields: ["backing"],
  });
  if (page.kind !== "native-load-image") throw new Error("Expected page");
  expect(page.items.rows).toEqual([
    { source_index: 0, record: { backing: report.regions[0]!.backing } },
  ]);
});
