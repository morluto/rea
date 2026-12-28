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
    {
      index: 1,
      parent: 0,
      depth: 1,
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
    ElementStart: 2,
    ElementEnd: 2,
    DocumentEnd: 1,
  },
  coverage: { status: "complete", records: 6, elements: 2 },
  limitations: [],
};

it.each([
  { max_elements: 1, ok: false },
  { max_records: 5, ok: false },
  { max_elements: 2, max_records: 6, ok: true },
])("admits a report only within the caller's budgets: %j", async (limits) => {
  const { ok, ...budgets } = limits;
  const service = new BamlService({
    close: async () => {},
    identity,
    inspect: async () => ({ ok: true, value: report }),
  });
  const result = await service.inspect({
    path: report.artifact.path,
    ...budgets,
  });
  expect(result.ok).toBe(ok);
});
