import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import {
  autoitAutohotkeySchema,
  classifyCompiledScript,
  type AutoitAutohotkeyReport,
} from "../native/autoitAutohotkey.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { autoitAutohotkeySummaryViewResultSchema } from "./summarySchemas/autoitAutohotkeySummarySchema.js";

const parent = (report: AutoitAutohotkeyReport): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "pe",
    },
    { id: "autoit-autohotkey", name: "AutoIt reader", version: "1" },
    {
      operation: "inspect_autoit_autohotkey",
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

it("bounds the AutoHotkey script rows and counts the rest from the report", () => {
  const scripts = Array.from({ length: 2_000 }, (_, index) => ({
    resource: { kind: "id" as const, id: index },
    offset: 0x1000 + index * 0x100,
    bytes: 32,
    sha256: index.toString(16).padStart(64, "0"),
    compiler_version: "2.0.18",
    utf8_bom: false,
    encoding: "utf-8" as const,
    text: "MsgBox 1\r\nExitApp\r\n",
    text_omitted: null,
  }));
  const facts = {
    autohotkey_scripts: scripts,
    autoit_containers: [],
    packer_sections: [],
  };
  const report = autoitAutohotkeySchema.parse({
    artifact: { path: "/artifacts/app.exe", sha256: "a".repeat(64), bytes: 1 },
    format: "pe",
    architecture: "x86",
    verdict: classifyCompiledScript(facts),
    ...facts,
    limitations: ["Static reader"],
  });
  const view = projectAnalysisView(parent(report), { kind: "summary" });
  if (!view.ok) throw view.error;
  const rows = autoitAutohotkeySummaryViewResultSchema.parse(view.value).summary
    .autohotkey_scripts;
  expect(rows.items.length).toBeGreaterThan(0);
  expect(rows.items.length).toBeLessThan(scripts.length);
  expect(rows.items.length + rows.omitted).toBe(scripts.length);
  expect(rows.items[0]).toEqual({
    resource: { kind: "id", id: 0 },
    offset: 0x1000,
    bytes: 32,
    sha256: "0".repeat(64),
    compiler_version: "2.0.18",
    encoding: "utf-8",
    text_omitted: null,
    lines: 2,
  });
});
