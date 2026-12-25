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
