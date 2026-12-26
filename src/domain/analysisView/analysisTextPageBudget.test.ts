import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { androidPackageReport } from "../../../tests/fixtures/androidPackageReport.js";
import { scenarioCaptureFixture } from "../../../tests/fixtures/browserScenarioCapture.js";
import { evmInterfaceFixture } from "../../../tests/fixtures/evm/interface.js";
import { emptyPcapCaptureFields } from "../../../tests/fixtures/pcap/emptyPcapCaptureFields.js";
import { wasmArtifactFixture } from "../../../tests/fixtures/wasm/artifact.js";
import {
  ANALYSIS_EVIDENCE_PREDICATE,
  createEvidence,
  evidenceSubject,
} from "../evidence.js";
import { ghidraFunctionDossier } from "../ghidraValues.fixture.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import type { PlaywrightTrace } from "../playwrightTrace/playwrightTrace.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewCoverage } from "./analysisViewCoverage.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { WIDEST_VIEW_PAGE_COVERAGE } from "./analysisViewPageBudget.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";

const ARTIFACT = { path: "/tmp/text-budget.bin", sha256: "b".repeat(64) };
const PARENT_ID = `ev_${"a".repeat(64)}`;

interface ProjectedTextPage {
  readonly text: string;
  readonly bytes: number;
  readonly coverage: AnalysisViewCoverage;
}

const readTextItem = (
  item: unknown,
  label: string,
): { readonly text: string } => {
  if (
    typeof item !== "object" ||
    item === null ||
    Array.isArray(item) ||
    !("text" in item) ||
    typeof item.text !== "string"
  )
    throw new Error(`Expected ${label} text item`);
  return { text: item.text };
};

const collectTextPages = (
  parent: AnalysisViewParent,
  requestForOffset: (offset: number) => AnalysisViewRequest,
  readPage: (
    result: Extract<
      ReturnType<typeof projectAnalysisView>,
      { ok: true }
    >["value"],
  ) => {
    readonly text: string | null;
    readonly coverage: AnalysisViewCoverage;
  },
  maxPages = 8,
): ProjectedTextPage[] => {
  const pages: ProjectedTextPage[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const res = projectAnalysisView(parent, requestForOffset(offset));
    if (!res.ok) throw res.error;
    const { text, coverage } = readPage(res.value);
    if (text === null) throw new Error("Expected retained text page");
    pages.push({
      text,
      bytes: Buffer.byteLength(JSON.stringify(res.value), "utf8"),
      coverage,
    });
    offset = coverage.next_offset;
    expect(pages.length).toBeLessThanOrEqual(maxPages);
  }
  return pages;
};

const procedureParent = (
  text: string,
  limitations: string[] = [],
): AnalysisViewParent => ({
  predicateType: ANALYSIS_EVIDENCE_PREDICATE,
  evidenceId: PARENT_ID,
  operation: "procedure_pseudo_code",
  normalizedResult: text,
  parameters: { procedure: "file-offset:0x1000", document: "" },
  artifact: ARTIFACT,
  limitations,
});

const readNativePseudocode = (
  result: Extract<
    ReturnType<typeof projectAnalysisView>,
    { ok: true }
  >["value"],
) => {
  if (result.kind !== "native" || result.view.facet !== "pseudocode")
    throw new Error(`Expected native pseudocode page, got ${result.kind}`);
  return {
    text: readTextItem(result.item, "native pseudocode").text,
    coverage: result.coverage,
  };
};

const availableTextBudgetForEmptyProcedure = (limit: number): number => {
  const probe = projectAnalysisView(procedureParent(""), {
    kind: "native",
    facet: "pseudocode",
    offset: 0,
    limit,
  });
  if (!probe.ok) throw probe.error;
  const reservedBytes = Buffer.byteLength(
    JSON.stringify({ ...probe.value, coverage: WIDEST_VIEW_PAGE_COVERAGE }),
    "utf8",
  );
  return ANALYSIS_VIEW_PAGE_BYTES - reservedBytes;
};

const verifyLargeTextAndControl = (
  parent: AnalysisViewParent,
  buildRequest: (offset: number, limit: number) => AnalysisViewRequest,
  readPage: (
    result: Extract<
      ReturnType<typeof projectAnalysisView>,
      { ok: true }
    >["value"],
  ) => {
    readonly text: string | null;
    readonly coverage: AnalysisViewCoverage;
  },
  expected: string,
) => {
  const pages = collectTextPages(
    parent,
    (offset) => buildRequest(offset, 2_000_000),
    readPage,
  );
  expect(pages).toHaveLength(2);
  for (const page of pages)
    expect(page.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(pages.map((page) => page.text).join("")).toBe(expected);

  const small = projectAnalysisView(parent, buildRequest(0, 64));
  if (!small.ok) throw small.error;
  const smallPage = readPage(small.value);
  expect(smallPage.text).toBe(expected.slice(0, 64));
  expect(smallPage.coverage.examined).toBe(64);
};

it("splits oversized pseudocode across byte-bounded pages for both analyze_function and procedure_pseudo_code", () => {
  const largeText = "a".repeat(1_048_100) + "b".repeat(251_900);
  const functionParent: AnalysisViewParent = {
    predicateType: ANALYSIS_EVIDENCE_PREDICATE,
    evidenceId: PARENT_ID,
    operation: "analyze_function",
    normalizedResult: {
      ...functionDossierSchema.parse(ghidraFunctionDossier()),
      pseudocode: largeText,
    },
    artifact: ARTIFACT,
    limitations: [],
  };
  for (const parent of [functionParent, procedureParent(largeText)]) {
    const pages = collectTextPages(
      parent,
      (offset) => ({
        kind: "native",
        facet: "pseudocode",
        offset,
        limit: 2_000_000,
      }),
      readNativePseudocode,
    );
    expect(pages).toHaveLength(2);
    expect(pages.map((page) => page.coverage)).toEqual([
      {
        status: "page",
        examined: pages[0]!.text.length,
        total: largeText.length,
        next_offset: pages[0]!.text.length,
        exhausted: false,
      },
      {
        status: "page",
        examined: largeText.length - pages[0]!.text.length,
        total: largeText.length,
        next_offset: null,
        exhausted: true,
      },
    ]);
    for (const page of pages)
      expect(page.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    expect(pages.map((page) => page.text).join("")).toBe(largeText);

    const suffix = projectAnalysisView(parent, {
      kind: "native",
      facet: "pseudocode",
      offset: largeText.length + 10,
      limit: 64,
    });
    if (!suffix.ok || suffix.value.kind !== "native")
      throw new Error("Expected empty suffix page");
    expect(suffix.value.item).toEqual({
      text: "",
      unit: "utf16-code-units",
    });
    expect(suffix.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: largeText.length,
      next_offset: null,
      exhausted: true,
    });
  }
});

it("keeps a pair whole when even the longest JSON escapes fit", () => {
  const limit = 4096;
  const prefix = "\u0001".repeat(limit - 1);
  const pages = collectTextPages(
    procedureParent(prefix + "😀\ud800"),
    (offset) => ({ kind: "native", facet: "pseudocode", offset, limit }),
    readNativePseudocode,
  );
  expect(pages.map((page) => page.text)).toEqual([prefix, "😀\ud800"]);
  expect(pages[0]!.coverage.next_offset).toBe(prefix.length);
});

it("accounts for JSON escapes, surrogate pairs, and unpaired surrogates at the byte boundary", () => {
  const available = availableTextBudgetForEmptyProcedure(500_000);
  const escapedCount = Math.floor(available / 6);
  const remainder = available % 6;
  const padding = remainder >= 4 ? "a".repeat(remainder - 3) : "";
  const prefix = "\u0001".repeat(escapedCount) + padding;
  const body = `${prefix}😀TAIL`;
  const sizedParent = procedureParent(body);

  const pages = collectTextPages(
    sizedParent,
    (offset) => ({
      kind: "native",
      facet: "pseudocode",
      offset,
      limit: 500_000,
    }),
    readNativePseudocode,
  );
  expect(pages).toHaveLength(2);
  expect(pages[0]!.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(pages[1]!.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(pages[0]!.text).toBe(prefix);
  expect(pages[1]!.text).toBe("😀TAIL");
  expect(pages[0]!.coverage).toEqual({
    status: "page",
    examined: prefix.length,
    total: body.length,
    next_offset: prefix.length,
    exhausted: false,
  });
  expect(pages[1]!.coverage).toEqual({
    status: "page",
    examined: 6,
    total: body.length,
    next_offset: null,
    exhausted: true,
  });
  expect(pages.map((page) => page.text).join("")).toBe(body);

  expect(
    projectAnalysisView(sizedParent, {
      kind: "native",
      facet: "pseudocode",
      offset: prefix.length,
      limit: 1,
    }),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });

  const lonePrefix =
    "\u0001".repeat(Math.floor((available - 6) / 6)) +
    "a".repeat(available % 6);
  const loneBody = `${lonePrefix}\ud800\ud800\udc01Z`;
  const lonePages = collectTextPages(
    procedureParent(loneBody),
    (offset) => ({
      kind: "native",
      facet: "pseudocode",
      offset,
      limit: 500_000,
    }),
    readNativePseudocode,
  );
  expect(lonePages).toHaveLength(2);
  expect(lonePages[0]!.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(lonePages[1]!.text).toBe("\ud800\udc01Z");
  expect(lonePages.map((page) => page.text).join("")).toBe(loneBody);
});

it("does not count the retained parent's caveats against a pseudocode page", () => {
  const parent = procedureParent("😀A", ["x".repeat(ANALYSIS_VIEW_PAGE_BYTES)]);
  const pages = collectTextPages(
    parent,
    (offset) => ({ kind: "native", facet: "pseudocode", offset, limit: 64 }),
    readNativePseudocode,
  );
  expect(pages).toHaveLength(1);
  expect(pages[0]!.text).toBe("😀A");
  expect(pages[0]!.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(pages[0]!.coverage).toMatchObject({
    examined: 3,
    next_offset: null,
    exhausted: true,
  });
});

it("advances one complete Unicode character when the envelope alone fills the page budget", () => {
  const parent = {
    ...procedureParent("😀A"),
    artifact: { ...ARTIFACT, path: "x".repeat(ANALYSIS_VIEW_PAGE_BYTES) },
  };
  const pages = collectTextPages(
    parent,
    (offset) => ({
      kind: "native",
      facet: "pseudocode",
      offset,
      limit: 64,
    }),
    readNativePseudocode,
  );
  expect(pages.map((page) => page.text)).toEqual(["😀", "A"]);
  expect(pages.map((page) => page.coverage)).toEqual([
    {
      status: "page",
      examined: 2,
      total: 3,
      next_offset: 2,
      exhausted: false,
    },
    {
      status: "page",
      examined: 1,
      total: 3,
      next_offset: null,
      exhausted: true,
    },
  ]);
});

it("bounds browser scenario text pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const largeDom = "d".repeat(1_048_100) + "e".repeat(251_900);
  const capture = scenarioCaptureFixture([]);
  const domBytes = Buffer.from(largeDom, "utf8");
  const stepZero = capture.steps[0]!;
  capture.steps[0] = {
    ...stepZero,
    artifacts: {
      ...stepZero.artifacts,
      dom: {
        state: "captured",
        value: {
          text: largeDom,
          bytes: domBytes.byteLength,
          sha256: createHash("sha256").update(domBytes).digest("hex"),
        },
      },
    },
  };
  verifyLargeTextAndControl(
    {
      predicateType: ANALYSIS_EVIDENCE_PREDICATE,
      evidenceId: PARENT_ID,
      operation: "capture_browser_scenario",
      normalizedResult: capture,
      artifact: null,
      limitations: [],
    },
    (offset, limit) => ({
      kind: "browser-scenario",
      collection: "text",
      step_index: 0,
      artifact: "dom",
      offset,
      limit,
    }),
    (result) => {
      if (
        result.kind !== "browser-scenario" ||
        result.items.collection !== "text" ||
        result.coverage.status === "unavailable"
      )
        throw new Error("Expected browser scenario text page");
      return { text: result.items.text, coverage: result.coverage };
    },
    largeDom,
  );
});

it("bounds pcap diagnostics text pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const largeStderr = "s".repeat(1_048_100) + "t".repeat(251_900);
  const target = {
    path: "/recordings/budget.pcap",
    sha256: "c".repeat(64),
    bytes: 24,
  };
  const report = {
    client: {
      tshark_command: "/usr/bin/tshark",
      tshark_source: "path",
      tshark_version: "4.6.6",
      tshark_resolved_path: null,
      tshark_sha256: null,
      tshark_identity_status: "unresolved",
      capinfos_command: "/usr/bin/capinfos",
      capinfos_source: "path",
      capinfos_version: "4.6.6",
      capinfos_resolved_path: null,
      capinfos_sha256: null,
      capinfos_identity_status: "unresolved",
    },
    target,
    ...emptyPcapCaptureFields(),
    diagnostics: { capinfos_stderr: "", tshark_stderr: largeStderr },
  };
  const pcapEvidence = createEvidence(
    { ...target, format: "file" },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "inspect_pcap_capture",
      parameters: { path: target.path },
      result: report,
      confidence: "derived",
      authority: "historical-reference",
    },
  );
  verifyLargeTextAndControl(
    {
      predicateType: pcapEvidence.predicate_type,
      evidenceId: pcapEvidence.evidence_id,
      operation: pcapEvidence.operation,
      normalizedResult: report,
      subject: pcapEvidence.subject,
      limitations: pcapEvidence.limitations,
    },
    (offset, limit) => ({
      kind: "pcap",
      facet: "diagnostics",
      stream: "tshark",
      offset,
      limit,
    }),
    (result) => {
      if (result.kind !== "pcap" || result.page.facet !== "diagnostics")
        throw new Error("Expected pcap diagnostics page");
      return { text: result.page.text, coverage: result.coverage };
    },
    largeStderr,
  );
});

it("bounds android manifest pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const largeBody = "m".repeat(1_048_100) + "z".repeat(251_900);

  const android = androidPackageReport();
  android.manifest = {
    ...android.manifest,
    text: largeBody,
    reported_total_bytes: largeBody.length,
  };
  verifyLargeTextAndControl(
    {
      predicateType: ANALYSIS_EVIDENCE_PREDICATE,
      evidenceId: PARENT_ID,
      operation: "inspect_android_package",
      normalizedResult: android,
      subject: evidenceSubject({
        path: "/retained.apk",
        sha256: "a".repeat(64),
        format: "apk",
      }),
      limitations: [],
    },
    (offset, limit) => ({ kind: "android", facet: "manifest", offset, limit }),
    (result) => {
      if (
        result.kind !== "android" ||
        !("facet" in result) ||
        result.facet !== "manifest"
      )
        throw new Error("Expected android manifest page");
      return { text: result.item.text, coverage: result.coverage };
    },
    largeBody,
  );
});

it("bounds evm bytecode_hex and wasm wat pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const largeBody = "w".repeat(1_048_100) + "x".repeat(251_900);

  const evm = evmInterfaceFixture();
  const largeHex = "aa".repeat(650_000);
  evm.bytecode = {
    ...evm.bytecode,
    hex: largeHex,
    bytes: 650_000,
    sha256: createHash("sha256")
      .update(Buffer.from(largeHex, "hex"))
      .digest("hex"),
  };
  verifyLargeTextAndControl(
    {
      predicateType: ANALYSIS_EVIDENCE_PREDICATE,
      evidenceId: PARENT_ID,
      operation: "inspect_evm_interface",
      normalizedResult: evm,
      subject: evidenceSubject({
        path: evm.artifact.path,
        format: "file",
        sha256: evm.artifact.sha256,
      }),
      limitations: [],
    },
    (offset, limit) => ({ kind: "evm", facet: "bytecode_hex", offset, limit }),
    (result) => {
      if (result.kind !== "evm") throw new Error("Expected evm page");
      return {
        text: readTextItem(result.item, "evm bytecode_hex").text,
        coverage: result.coverage,
      };
    },
    largeHex,
  );

  const wasm = wasmArtifactFixture();
  wasm.wat = {
    ...wasm.wat,
    text: largeBody,
    sha256: createHash("sha256").update(largeBody, "utf8").digest("hex"),
  };
  verifyLargeTextAndControl(
    {
      predicateType: ANALYSIS_EVIDENCE_PREDICATE,
      evidenceId: PARENT_ID,
      operation: "inspect_wasm_artifact",
      normalizedResult: wasm,
      subject: evidenceSubject({
        path: wasm.artifact.path,
        format: "file",
        sha256: wasm.artifact.sha256,
      }),
      limitations: [],
    },
    (offset, limit) => ({ kind: "wasm", facet: "wat", offset, limit }),
    (result) => {
      if (result.kind !== "wasm") throw new Error("Expected wasm page");
      return {
        text: readTextItem(result.item, "wasm wat").text,
        coverage: result.coverage,
      };
    },
    largeBody,
  );
});

it("bounds playwright event-text pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const largeBody = "p".repeat(1_048_100) + "q".repeat(251_900);

  const traceSha = "d".repeat(64);
  const eventId = `trace_event_${traceSha}`;
  const traceReport: PlaywrightTrace = {
    kind: "playwright-trace",
    trace_id: `playwright_trace_${traceSha}`,
    decoder_profile: "playwright-trace-v10",
    artifact: { path: "/trace.zip", sha256: traceSha, bytes: 64 },
    ordering: "per-stream-source-order-only",
    streams: [],
    members: [],
    events: [
      {
        event_id: eventId,
        stream_id: `trace_stream_${traceSha}`,
        ordinal: 0,
        source: {
          member_id: `trace_member_${traceSha}`,
          line: 1,
          record_pointer: "",
        },
        kind: "console",
        call_id: null,
        page_id: null,
        time: null,
        method: null,
        url: null,
        status: null,
        text: largeBody,
        selector: null,
        resource_references: [],
        credential_redacted: false,
        reported: {},
        numeric_literals: [],
        redactions: [],
      },
    ],
    diagnostics: [],
    summary: {
      events: 1,
      action_before: 0,
      action_after: 0,
      console: 1,
      network: 0,
      screenshots: 0,
      unavailable_references: 0,
    },
    source_coverage: {
      recording_completeness: "unknown",
      interpretation: "scoped",
      resource_contents: "not-decoded",
    },
    limitations: [],
  };
  verifyLargeTextAndControl(
    {
      predicateType: ANALYSIS_EVIDENCE_PREDICATE,
      evidenceId: PARENT_ID,
      operation: "inspect_playwright_trace",
      normalizedResult: traceReport,
      artifact: traceReport.artifact,
      limitations: [],
    },
    (offset, limit) => ({
      kind: "playwright-trace",
      collection: "event-text",
      event_id: eventId,
      offset,
      limit,
    }),
    (result) => {
      if (
        result.kind !== "playwright-trace" ||
        result.view.collection !== "event-text"
      )
        throw new Error("Expected playwright event-text page");
      return {
        text: readTextItem(result.items[0], "playwright event-text").text,
        coverage: result.coverage,
      };
    },
    largeBody,
  );
});

const batchParent = (
  pseudocode: string,
  name = "main",
): AnalysisViewParent => ({
  predicateType: ANALYSIS_EVIDENCE_PREDICATE,
  evidenceId: PARENT_ID,
  operation: "batch_decompile",
  normalizedResult: {
    items: [
      {
        address: "main",
        procedure: { status: "resolved", address: "0x401000", name },
        status: "ok",
        pseudocode,
        limitations: [],
      },
    ],
    total: 1,
    succeeded: 1,
    failed: 0,
    remaining: 0,
  },
  artifact: ARTIFACT,
  limitations: [],
});

it("bounds batch-decompile pseudocode pages within ANALYSIS_VIEW_PAGE_BYTES", () => {
  const body = "中".repeat(600_000);
  const pages = collectTextPages(
    batchParent(body),
    (offset) => ({
      kind: "batch-decompile",
      collection: "pseudocode",
      index: 0,
      offset,
      limit: 600_000,
    }),
    (result) => {
      if (result.kind !== "batch-decompile" || !("item" in result))
        throw new Error("Expected a batch-decompile pseudocode page");
      return { text: result.item.text, coverage: result.coverage };
    },
  );
  for (const page of pages)
    expect(page.bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
  expect(pages).toHaveLength(2);
  expect(pages.map((page) => page.text).join("")).toBe(body);
});

it.each([0, 2])(
  "summarizes the batch when pseudocode metadata cannot fit at offset %i",
  (offset) => {
    const parent = batchParent("😀", "x".repeat(ANALYSIS_VIEW_PAGE_BYTES));
    const result = projectAnalysisView(parent, {
      kind: "batch-decompile",
      collection: "pseudocode",
      index: 0,
      offset,
      limit: 2,
    });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      kind: "summary",
      view: { kind: "summary" },
      parent_evidence_id: PARENT_ID,
      summary: {
        pseudocode: { code_units: 2, largest: { index: 0, code_units: 2 } },
      },
      unknowns: expect.arrayContaining([
        expect.stringContaining("Read or export the parent Evidence"),
      ]),
    });
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  },
);

it("bounds the fallback batch summary when parent metadata also fills the page", () => {
  const large = "x".repeat(ANALYSIS_VIEW_PAGE_BYTES);
  const parent: AnalysisViewParent = {
    ...batchParent("A"),
    artifact: { ...ARTIFACT, path: `/${large}` },
    provider: { id: "fixture", name: large, version: "1" },
  };
  const result = projectAnalysisView(parent, {
    kind: "batch-decompile",
    collection: "pseudocode",
    index: 0,
    offset: 0,
    limit: 1,
  });
  if (!result.ok) throw result.error;
  expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(result.value).toMatchObject({
    kind: "summary",
    parent_evidence_id: PARENT_ID,
    artifact: { path: "", sha256: ARTIFACT.sha256 },
    summary: { source_provider: null, decompiling_provider: null },
    unknowns: expect.arrayContaining([
      expect.stringContaining("Provider details are omitted"),
      expect.stringContaining("The artifact path is omitted"),
    ]),
  });
});
