import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { BamlService } from "./BamlService.js";
import type { BamlDocument } from "../../domain/managed/baml.js";

const identity = {
  id: "fixture-baml",
  name: "Source-owned BAML reader seam",
  version: "1",
};

const report: BamlDocument = {
  artifact: { path: "/artifacts/main.baml", sha256: "a".repeat(64), bytes: 64 },
  format: {
    feature: "MSBAML",
    reader_version: "0.96",
    updater_version: "0.96",
    writer_version: "0.96",
  },
  known_types_source: "dotnet/wpf bddc4298",
  class_name: "App.MainWindow",
  assemblies: [{ id: 1, name: "App" }],
  types: [{ id: 0, name: "App.MainWindow", assembly: "App" }],
  xml_namespaces: [],
  clr_mappings: [],
  elements: [
    {
      index: 0,
      parent: null,
      depth: 0,
      type: "App.MainWindow",
      property: null,
      role: "element",
      name: null,
      key: null,
      uid: null,
      connection_id: null,
      properties: [],
      content: [],
    },
  ],
  bindings: [],
  resource_references: [],
  record_counts: {
    DocumentStart: 1,
    ElementStart: 1,
    ElementEnd: 1,
    DocumentEnd: 1,
  },
  coverage: { status: "complete", records: 4, elements: 1 },
  limitations: [],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "main.baml",
    (inspect) => new BamlService({ close: async () => {}, identity, inspect }),
    "/artifacts/main\0.baml",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) => new BamlService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_baml",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("refuses a report that exceeds the caller's element budget", async () => {
  const service = new BamlService({
    close: async () => {},
    identity,
    inspect: async () => ({ ok: true, value: report }),
  });
  const result = await service.inspect({
    path: report.artifact.path,
    max_elements: 1,
    max_records: 3,
  });
  expect(result.ok).toBe(false);
});
