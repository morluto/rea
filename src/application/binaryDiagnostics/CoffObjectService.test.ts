import { describe, expect, it } from "vitest";

import { err, ok } from "../../domain/result.js";
import type { CoffObject } from "../../domain/native/coffObject.js";
import type { CoffObjectPort } from "../../ports/binaryDiagnostics/CoffObjectPort.js";
import { CoffObjectService } from "./CoffObjectService.js";

const SHA = "a".repeat(64);

const report = (overrides: Partial<CoffObject> = {}): CoffObject => ({
  artifact: { path: "/tmp/a.obj", sha256: SHA, bytes: 100 },
  format: "coff-object",
  header: {
    machine: { value: 0x8664, name: "amd64" },
    section_count: 0,
    timestamp: 0,
    symbol_table_offset: 0,
    symbol_count: 0,
    optional_header_bytes: 0,
    characteristics: 0,
    characteristic_flags: [],
    string_table_bytes: null,
  },
  coverage: {
    sections: { status: "complete", total: 0 },
    symbols: { status: "complete", total: 0, slots: 0 },
    relocations: { status: "complete", total: 0 },
  },
  page: {
    view: "sections",
    offset: 0,
    limit: 64,
    returned: 0,
    total: 0,
    next_offset: null,
  },
  sections: [],
  symbols: [],
  relocations: [],
  limitations: [],
  ...overrides,
});

const serve = (value: CoffObject): CoffObjectService => {
  const port: CoffObjectPort = {
    identity: { id: "recording", name: "recording", version: "1" },
    inspect: () => Promise.resolve(ok(value)),
  };
  return new CoffObjectService(port);
};

describe("COFF object service", () => {
  it("accepts a page that agrees with the request", async () => {
    const result = await serve(report()).inspect({ path: "/tmp/a.obj" });
    expect(result.ok).toBe(true);
  });

  it.each([
    [
      "a page for another view",
      report({ page: { ...report().page, view: "symbols" } }),
    ],
    [
      "a total that disagrees with coverage",
      report({ page: { ...report().page, total: 3 } }),
    ],
    [
      "rows from a view that was not requested",
      report({
        relocations: [
          {
            section_index: 1,
            ordinal: 0,
            address: 0,
            symbol_index: 0,
            type: 0,
            type_name: null,
          },
        ],
      }),
    ],
    [
      "a section count that disagrees with the header",
      report({
        coverage: {
          ...report().coverage,
          sections: { status: "complete", total: 2 },
        },
      }),
    ],
  ])("rejects %s", async (_name, value) => {
    const result = await serve(value).inspect({ path: "/tmp/a.obj" });
    expect(result.ok).toBe(false);
  });

  it("passes a provider refusal through", async () => {
    const failure = new Error("refused");
    const service = new CoffObjectService({
      identity: { id: "recording", name: "recording", version: "1" },
      inspect: () => Promise.resolve(err(failure as never)),
    });
    expect((await service.inspect({ path: "/tmp/a.obj" })).ok).toBe(false);
  });
});
