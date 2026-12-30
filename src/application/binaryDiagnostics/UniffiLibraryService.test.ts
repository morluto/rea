import { expect, it } from "vitest";
import { UniffiLibraryService } from "./UniffiLibraryService.js";
import type { UniffiLibrary } from "../../domain/native/uniffiLibrary.js";
import { UNIFFI_LIBRARY_PROVIDER } from "../../domain/investigationProviders.js";

const report: UniffiLibrary = {
  artifact: {
    path: "/artifacts/engine.dll",
    sha256: "a".repeat(64),
    bytes: 4096,
  },
  format: "pe",
  architecture: "amd64",
  namespaces: [
    {
      name: "engine",
      contract_version: 26,
      metadata: [],
      objects: [],
      functions: [],
      callback_interfaces: [],
      runtime_symbols: 3,
      unclassified_symbols: [],
    },
  ],
  coverage: { status: "complete", exports: 3, uniffi_exports: 3 },
  limitations: [],
};

it("refuses a report with more exports than the caller allowed", async () => {
  const service = new UniffiLibraryService({
    close: async () => {},
    identity: UNIFFI_LIBRARY_PROVIDER,
    inspect: async () => ({ ok: true, value: report }),
  });
  const result = await service.inspect({
    path: report.artifact.path,
    max_entries: 2,
  });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
  const exact = await service.inspect({
    path: report.artifact.path,
    max_entries: 3,
  });
  if (!exact.ok) throw exact.error;
  expect(exact.value.normalized_result).toEqual(report);
});
