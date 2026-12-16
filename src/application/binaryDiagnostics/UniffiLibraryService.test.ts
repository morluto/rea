import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { UniffiLibraryService } from "./UniffiLibraryService.js";
import type { UniffiLibrary } from "../../domain/native/uniffiLibrary.js";

const identity = {
  id: "fixture-uniffi-library",
  name: "Source-owned UniFFI reader seam",
  version: "1",
};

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
      functions: [
        {
          name: "version",
          symbol: "uniffi_engine_fn_func_version",
          checksum: 1,
        },
      ],
      callback_interfaces: [],
      runtime_symbols: 0,
      unclassified_symbols: [],
    },
  ],
  coverage: { status: "complete", exports: 3, uniffi_exports: 3 },
  limitations: [],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "engine.dll",
    (inspect) =>
      new UniffiLibraryService({ close: async () => {}, identity, inspect }),
    "/artifacts/engine\0.dll",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new UniffiLibraryService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_uniffi_library",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("refuses a report with more exports than the caller allowed", async () => {
  const service = new UniffiLibraryService({
    close: async () => {},
    identity,
    inspect: async () => ({ ok: true, value: report }),
  });
  const result = await service.inspect({
    path: report.artifact.path,
    max_entries: 2,
  });
  expect(result.ok).toBe(false);
});
