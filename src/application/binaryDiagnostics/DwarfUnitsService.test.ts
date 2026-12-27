import { parseEvidence } from "../../domain/evidence.js";
import { expect, it } from "vitest";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { DWARF_UNITS_PROVIDER } from "../../domain/investigationProviders.js";
import type { DwarfUnitsReport } from "../../domain/native/dwarfUnits.js";
import { ok } from "../../domain/result.js";
import { DwarfUnitsService } from "./DwarfUnitsService.js";

const report: DwarfUnitsReport = {
  artifact: {
    path: "/artifacts/program",
    sha256: "a".repeat(64),
    bytes: 128,
  },
  format: "elf",
  bits: 64,
  byte_order: "little",
  machine: 62,
  architecture: "x86_64",
  sections: [],
  debug_info: "absent",
  omissions: [
    {
      name: ".debug_info",
      reason: ".debug_info was not observed in this file",
    },
  ],
  units: [],
  total_units: 0,
  page: { offset: 0, limit: 32, next_offset: null },
  coverage: { status: "complete", reason: null },
  limitations: [
    "Child DIEs, types, line tables, and location expressions are not read.",
    "This file has no .debug_info section. That does not establish that a separate debug file is absent.",
  ],
};

const serviceReturning = (value: DwarfUnitsReport, onInspect?: () => void) =>
  new DwarfUnitsService({
    identity: DWARF_UNITS_PROVIDER,
    inspect: async () => {
      onInspect?.();
      return ok(value);
    },
  });

const selectedReport = (subtype: number): DwarfUnitsReport => ({
  ...report,
  format: "macho",
  architecture: "arm64",
  selected_slice: {
    kind: "macho-selected-image-v1",
    container: "fat",
    offset: 4096,
    byte_length: 128,
    cpu_type: 0x0100000c,
    cpu_subtype: subtype,
    container_table_sha256: "b".repeat(64),
  },
});

it("records absent debug info for this file", async () => {
  const result = await serviceReturning(report).inspect({
    path: report.artifact.path,
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    confidence: "observed",
    subject: { identity: { format: "elf", architecture: "x86_64" } },
    normalized_result: report,
  });
});

it.each([{ offset: 1 }, { limit: 33 }, { max_file_bytes: 64 }])(
  "rejects a report that disagrees with the requested page or file budget %j",
  async (options) => {
    const { max_file_bytes, ...page } = options;
    const value = { ...report, page: { ...report.page, ...page } };
    const result = await serviceReturning(value).inspect({
      path: report.artifact.path,
      ...(max_file_bytes === undefined ? {} : { max_file_bytes }),
    });
    if (result.ok) throw new Error("Unexpected report");
    expect(result.error).toBeInstanceOf(AnalysisOutputError);
  },
);

it("rejects a slice selection the caller did not request", async () => {
  const result = await serviceReturning(selectedReport(0)).inspect({
    path: report.artifact.path,
  });
  if (result.ok) throw new Error("Unexpected slice");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
});

it("retains caller-selected parameters if cancellation arrives as the provider completes", async () => {
  const evidenceIds = [];
  for (const parameters of [
    { path: report.artifact.path },
    {
      path: report.artifact.path,
      offset: 0,
      limit: 32,
      max_file_bytes: 67_108_864,
    },
  ]) {
    const controller = new AbortController();
    const result = await serviceReturning(report, () =>
      controller.abort(),
    ).inspect(parameters, { signal: controller.signal });
    if (result.ok) throw new Error("Expected late cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    const evidence = parseEvidence(result.error.partialObservation);
    expect(evidence.parameters).toEqual(parameters);
    expect(evidence.normalized_result).toEqual(report);
    evidenceIds.push(evidence.evidence_id);
  }
  expect(evidenceIds[0]).not.toBe(evidenceIds[1]);
});

it.each([
  { architecture: "arm64e", subtype: "0x80000002", accepted: true },
  { architecture: "arm64e", subtype: "0x8000000c", accepted: false },
  { architecture: "arm64e", subtype: "0x0", accepted: false },
  { architecture: "arm64e.x1", subtype: "0x8000000c", accepted: true },
  { architecture: "arm64e.x1", subtype: "0x80000002", accepted: false },
] as const)(
  "accepts $architecture for a report of subtype $subtype: $accepted",
  async ({ architecture, subtype, accepted }) => {
    const result = await serviceReturning(
      selectedReport(Number(subtype)),
    ).inspect({ path: report.artifact.path, architecture });
    if (accepted) {
      if (!result.ok) throw result.error;
      expect(result.value).toMatchObject({
        normalized_result: { architecture: "arm64" },
      });
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
    }
  },
);
