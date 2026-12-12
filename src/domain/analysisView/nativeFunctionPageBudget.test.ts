import { describe, expect, it } from "vitest";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../evidence.js";
import { ghidraFunctionDossier } from "../ghidraValues.fixture.js";
import {
  functionDossierSchema,
  type FunctionDossier,
} from "../native/functionDossier.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const ARTIFACT = { path: "/tmp/native-budget.bin", sha256: "b".repeat(64) };
const PARENT_ID = `ev_${"a".repeat(64)}`;

const parentFor = (
  overrides: Partial<FunctionDossier>,
): AnalysisViewParent => ({
  predicateType: ANALYSIS_EVIDENCE_PREDICATE,
  evidenceId: PARENT_ID,
  operation: "analyze_function",
  normalizedResult: {
    ...functionDossierSchema.parse(ghidraFunctionDossier()),
    ...overrides,
  },
  limitations: [],
  artifact: ARTIFACT,
});

const collectValueFlowPages = (parent: AnalysisViewParent, limit = 64) => {
  const rows: unknown[] = [];
  const pageSizes: number[] = [];
  const pageBytes: number[] = [];
  const nextOffsets: Array<number | null> = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const res = projectAnalysisView(parent, {
      kind: "native",
      facet: "value_flow_operations",
      offset,
      limit,
    });
    if (!res.ok) throw res.error;
    if (res.value.kind !== "native")
      throw new Error(`Expected native view, received ${res.value.kind}`);
    const page = res.value;
    if (!Array.isArray(page.item))
      throw new Error("Expected array item on native row facet page");
    const bytes = Buffer.byteLength(JSON.stringify(page), "utf8");
    expect(page.item.length).toBeGreaterThan(0);
    rows.push(...page.item);
    pageSizes.push(page.item.length);
    pageBytes.push(bytes);
    nextOffsets.push(page.coverage.next_offset);
    offset = page.coverage.next_offset;
  }
  return { rows, pageSizes, pageBytes, nextOffsets };
};

const availableValueFlow = () => {
  const baseDossier = functionDossierSchema.parse(ghidraFunctionDossier());
  const flow = baseDossier.native_value_flow;
  if (flow === null || !flow.available) {
    throw new Error("Expected available native_value_flow fixture");
  }
  const baseOp = flow.operations[0];
  if (baseOp === undefined) {
    throw new Error("Expected at least one fixture value-flow operation");
  }
  return { flow, baseOp };
};

describe("nativeFunctionView page byte budget", () => {
  it("fits multi-row value_flow_operations pages within ANALYSIS_VIEW_PAGE_BYTES and handles empty suffixes", () => {
    const { flow, baseOp } = availableValueFlow();
    const operations = Array.from({ length: 16 }, (_, idx) => ({
      ...baseOp,
      opcode: idx % 2 === 0 ? "COPY" : "LOAD",
      id: `0x${(0x401000 + idx * 4).toString(16)}#${String(idx)}_${"v".repeat(90_000)}`,
    }));
    const parent = parentFor({
      native_value_flow: { ...flow, operations },
    });

    const collected = collectValueFlowPages(parent, 16);
    expect(collected.pageSizes).toEqual([11, 5]);
    expect(collected.nextOffsets).toEqual([11, null]);
    for (const bytes of collected.pageBytes) {
      expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    }
    expect(collected.rows).toEqual(operations);

    const beyond = projectAnalysisView(parent, {
      kind: "native",
      facet: "value_flow_operations",
      offset: 20,
      limit: 16,
    });
    if (!beyond.ok || beyond.value.kind !== "native")
      throw new Error("Expected native empty suffix");
    expect(beyond.value.item).toEqual([]);
    expect(beyond.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: 16,
      next_offset: null,
      exhausted: true,
    });

    const emptyParent = parentFor({ assembly: [] });
    const emptyRes = projectAnalysisView(emptyParent, {
      kind: "native",
      facet: "assembly",
      offset: 0,
      limit: 16,
    });
    if (!emptyRes.ok || emptyRes.value.kind !== "native")
      throw new Error("Expected empty native assembly page");
    expect(emptyRes.value.item).toEqual([]);
    expect(emptyRes.value.coverage).toEqual({
      status: "empty",
      examined: 0,
      total: 0,
      next_offset: null,
      exhausted: true,
    });
  });

  it("isolates and retains an oversized singleton value-flow row for transport delivery", () => {
    const { flow, baseOp } = availableValueFlow();
    const operations = [
      { ...baseOp, opcode: "COPY", id: "0x401000#0" },
      {
        ...baseOp,
        opcode: "LOAD",
        id: `0x401004#1_${"z".repeat(1_150_000)}`,
      },
      { ...baseOp, opcode: "STORE", id: "0x401008#2" },
    ];
    const parent = parentFor({
      native_value_flow: { ...flow, operations },
    });

    const collected = collectValueFlowPages(parent, 64);
    expect(collected.pageSizes).toEqual([1, 1, 1]);
    expect(collected.nextOffsets).toEqual([1, 2, null]);
    expect(collected.pageBytes[0]).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(collected.pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
    expect(collected.pageBytes[2]).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(collected.rows).toEqual(operations);
  });
});
