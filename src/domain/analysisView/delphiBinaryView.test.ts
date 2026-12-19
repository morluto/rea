import { expect, it } from "vitest";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../analysisResourceLimits.js";
import { createEvidence } from "../evidence.js";
import {
  classifyDelphiBinary,
  delphiBinarySchema,
  type DelphiBinaryReport,
} from "../native/delphiBinary.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { delphiBinarySummaryViewResultSchema } from "./summarySchemas/delphiBinarySummarySchema.js";

const parent = (report: DelphiBinaryReport): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "pe",
    },
    { id: "delphi-binary", name: "Delphi reader", version: "1" },
    {
      operation: "inspect_delphi_binary",
      parameters: { path: report.artifact.path },
      result: report,
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    subject: evidence.subject,
    normalizedResult: report,
    limitations: [],
  };
};

it("bounds the scanned section names in the summary and counts the rest", () => {
  const sections = Array.from(
    { length: 65_535 },
    (_, index) => `.s${index.toString().padStart(5, "0")}`,
  );
  const facts = {
    package_info: null,
    dvclal: null,
    vmt: {
      layouts: [],
      classes: [],
      coverage: {
        status: "complete" as const,
        stop_reason: null,
        sections,
        candidates: 0,
        rejected: 0,
      },
    },
    forms: {
      resources: [],
      items: [],
      coverage: {
        status: "complete" as const,
        located: 0,
        decoded: 0,
        objects: 0,
        properties: 0,
      },
    },
    packer_sections: [],
  };
  const report = delphiBinarySchema.parse({
    artifact: { path: "/artifacts/app.exe", sha256: "a".repeat(64), bytes: 1 },
    format: "pe32",
    architecture: "x86",
    image_base: "0x400000",
    verdict: classifyDelphiBinary(facts),
    ...facts,
    limitations: ["Static reader"],
  });

  const view = projectAnalysisView(parent(report), { kind: "summary" });
  if (!view.ok) throw view.error;
  expect(JSON.stringify(view.value).length).toBeLessThan(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES / 2,
  );
  const scanned = delphiBinarySummaryViewResultSchema.parse(view.value).summary
    .vmt.coverage.sections;
  expect(scanned.items).toEqual(sections.slice(0, scanned.items.length));
  expect(scanned.items.length).toBeGreaterThan(0);
  expect(scanned.items.length + scanned.omitted).toBe(sections.length);
});

it("bounds form resource names in the summary apart from the form rows", () => {
  const resources = Array.from({ length: 200 }, (_, index) => ({
    kind: "name" as const,
    name: `TFORM${index.toString().padStart(4, "0")}_${"X".repeat(64)}`,
  }));
  const items = resources.map((_, index) => ({
    resource_index: index,
    language: { kind: "id" as const, id: 0 },
    offset: 0x1000 + index * 0x100,
    bytes: 0x80,
    status: "decoded" as const,
    error: null,
    stop_reason: null,
    root_class: "TForm1",
    root_name: "Form1",
    root_class_vmt_rva: null,
    objects: [],
    collection_items: [],
    event_handlers: [],
    trailing_bytes: 0,
  }));
  const facts = {
    package_info: null,
    dvclal: null,
    vmt: {
      layouts: [],
      classes: [],
      coverage: {
        status: "complete" as const,
        stop_reason: null,
        sections: [],
        candidates: 0,
        rejected: 0,
      },
    },
    forms: {
      resources,
      items,
      coverage: {
        status: "complete" as const,
        located: items.length,
        decoded: items.length,
        objects: 0,
        properties: 0,
      },
    },
    packer_sections: [],
  };
  const report = delphiBinarySchema.parse({
    artifact: { path: "/artifacts/app.exe", sha256: "a".repeat(64), bytes: 1 },
    format: "pe32",
    architecture: "x86",
    image_base: "0x400000",
    verdict: classifyDelphiBinary(facts),
    ...facts,
    limitations: ["Static reader"],
  });

  const view = projectAnalysisView(parent(report), { kind: "summary" });
  if (!view.ok) throw view.error;
  expect(JSON.stringify(view.value).length).toBeLessThan(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES / 2,
  );
  const forms = delphiBinarySummaryViewResultSchema.parse(view.value).summary
    .forms;
  expect(forms.resources.items).toEqual(
    resources.slice(0, forms.resources.items.length),
  );
  expect(forms.resources.items.length).toBeGreaterThan(0);
  expect(forms.resources.items.length + forms.resources.omitted).toBe(200);
  expect(forms.items.items[1]?.resource_index).toBe(1);
  expect(forms.items.items.length + forms.items.omitted).toBe(200);
});

it("keeps the facts read before a malformed PACKAGEINFO name in the summary", () => {
  const facts = {
    package_info: {
      status: "malformed" as const,
      offset: 0x2000,
      bytes: 0x40,
      flags: 0x48000000,
      module_type: "package" as const,
      producer: "c++builder" as const,
      requires: ["rtl"],
      units: [
        { name: "System", flags: 0 },
        { name: "Unit1", flags: 0 },
      ],
      reason: "DCP name is unreadable.",
    },
    dvclal: null,
    vmt: {
      layouts: [],
      classes: [],
      coverage: {
        status: "complete" as const,
        stop_reason: null,
        sections: [],
        candidates: 0,
        rejected: 0,
      },
    },
    forms: {
      resources: [],
      items: [],
      coverage: {
        status: "complete" as const,
        located: 0,
        decoded: 0,
        objects: 0,
        properties: 0,
      },
    },
    packer_sections: [],
  };
  const report = delphiBinarySchema.parse({
    artifact: { path: "/artifacts/app.bpl", sha256: "a".repeat(64), bytes: 1 },
    format: "pe32",
    architecture: "x86",
    image_base: "0x400000",
    verdict: classifyDelphiBinary(facts),
    ...facts,
    limitations: ["Static reader"],
  });
  expect(report.verdict.producer).toBeNull();
  const view = projectAnalysisView(parent(report), { kind: "summary" });
  if (!view.ok) throw view.error;
  expect(
    delphiBinarySummaryViewResultSchema.parse(view.value).summary.package_info,
  ).toEqual({
    status: "malformed",
    offset: 0x2000,
    bytes: 0x40,
    module_type: "package",
    producer: "c++builder",
    requires: { items: ["rtl"], omitted: 0 },
    unit_count: 2,
    stop_reason: null,
    reason: "DCP name is unreadable.",
  });
});
