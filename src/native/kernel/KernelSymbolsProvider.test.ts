import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { KernelSymbolsService } from "../../application/binaryDiagnostics/KernelSymbolsService.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { parseEvidence } from "../../domain/evidence.js";
import { err } from "../../domain/result.js";
import {
  inspectKernelSymbolsInputSchema,
  type KernelSymbols,
} from "../../domain/native/kernelSymbols.js";
import {
  defaultSymbols,
  kallsymsImage,
  type KallsymsFixtureOptions,
} from "./KernelSymbols.fixture.js";
import { KernelSymbolsProvider } from "./KernelSymbolsProvider.js";

const inspect = async (bytes: Buffer, input: Record<string, unknown> = {}) => {
  const root = await createTestTempDirectory("rea-kallsyms-");
  const path = join(root, "vmlinux");
  await writeFile(path, bytes);
  const provider = new KernelSymbolsProvider();
  try {
    return await provider.inspect(
      inspectKernelSymbolsInputSchema.parse({ path, ...input }),
    );
  } finally {
    await provider.close();
  }
};

const report = async (
  ...args: Parameters<typeof inspect>
): Promise<KernelSymbols> => {
  const result = await inspect(...args);
  if (!result.ok) throw result.error;
  return result.value;
};

const refusal = async (...args: Parameters<typeof inspect>) => {
  const result = await inspect(...args);
  if (result.ok) throw new Error("Expected a refusal");
  return result.error;
};

describe("kallsyms tables", () => {
  const layouts: readonly [string, KallsymsFixtureOptions][] = [
    ["64-bit little-endian", { alignment: 8, order: "little" }],
    ["64-bit big-endian", { alignment: 8, order: "big" }],
    ["32-bit little-endian", { alignment: 4, order: "little" }],
    ["32-bit big-endian", { alignment: 4, order: "big" }],
    ["a table placed at an odd file offset", { leading: 68 }],
  ];

  it.each(layouts)("locates and decodes a %s image", async (_name, options) => {
    const value = await report(kallsymsImage(options));
    expect(value.status).toBe("located");
    expect(value.layout).toMatchObject({
      byte_order: options.order ?? "little",
    });
    expect(value.coverage.symbols.total).toBe(3);
    expect(value.symbols).toEqual([
      { index: 0, type: "T", name: { text: "sys_read" } },
      { index: 1, type: "t", name: { text: "do_work_ops" } },
      { index: 2, type: "T", name: { text: "fn_2" } },
    ]);
  });

  it("reports table offsets", async () => {
    const value = await report(kallsymsImage({ leading: 64 }), { limit: 0 });
    expect(value.tables?.num_syms).toEqual({ offset: 64, value: 3 });
    expect(value.tables?.names.offset).toBe(72);
    expect(value.symbols).toEqual([]);
    expect(value.page.next_offset).toBe(0);
  });

  it("pages across a marker boundary", async () => {
    const symbols = defaultSymbols(600);
    const value = await report(kallsymsImage({ symbols }), {
      offset: 255,
      limit: 3,
    });
    expect(value.tables?.markers.count).toBe(3);
    expect(value.symbols.map((row) => row.index)).toEqual([255, 256, 257]);
    expect(value.symbols[1]?.name).toEqual({ text: "fn_256" });
    expect(value.page.next_offset).toBe(258);
  });

  it("decodes an entry whose length needs two bytes", async () => {
    const long = "x".repeat(200);
    const value = await report(
      kallsymsImage({
        symbols: [{ type: "D", name: long }, ...defaultSymbols(2)],
      }),
    );
    expect(value.symbols[0]?.name).toEqual({ text: long });
    expect(value.symbols[1]?.name).toEqual({ text: "sys_read" });
  });

  it("reports not_found for bytes with no token table", async () => {
    const value = await report(Buffer.alloc(4096, 0x41));
    expect(value).toMatchObject({
      status: "not_found",
      tables: null,
      layout: null,
      coverage: { symbols: { total: 0 } },
    });
    expect(value.limitations[0]).toContain("not proof");
  });

  it("reports not_found when the digit tokens are not the digits", async () => {
    const value = await report(kallsymsImage({ omitDigits: true }));
    expect(value.status).toBe("not_found");
  });

  it("refuses a name budget smaller than the page needs", async () => {
    const error = await refusal(kallsymsImage(), { max_text_bytes: 3 });
    expect(error).toMatchObject({
      reportedLimits: { boundary: "max_text_bytes", maximum: 3 },
    });
  });
});

describe("kallsyms refusals", () => {
  const cases: readonly [string, KallsymsFixtureOptions][] = [
    ["a num_syms that disagrees with the markers", { numSyms: 900 }],
    ["a marker that disagrees with the names", { markerShift: 2 }],
  ];

  it.each(cases)("refuses %s", async (_name, options) => {
    const error = await refusal(kallsymsImage(options));
    expect(error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "malformed", format: "kallsyms" },
    });
  });

  it("does not claim a table whose index disagrees with its tokens", async () => {
    const value = await report(kallsymsImage({ indexShift: 1 }));
    expect(value.status).toBe("not_found");
  });

  it("refuses two token tables in one image", async () => {
    const one = kallsymsImage();
    const error = await refusal(Buffer.concat([one, one]));
    expect(error).toMatchObject({
      failure: { kind: "malformed", format: "kallsyms" },
    });
  });
});

describe("completed reports", () => {
  it("keeps Evidence for a report carried by a late failure", async () => {
    const completed = await report(kallsymsImage());
    const service = new KernelSymbolsService({
      identity: new KernelSymbolsProvider().identity,
      inspect: () =>
        Promise.resolve(
          err(
            new AnalysisCancelledError("inspect_kernel_symbols", {
              partialObservation: completed,
            }),
          ),
        ),
    });
    const result = await service.inspect({ path: completed.artifact.path });
    if (result.ok) throw new Error("Expected the carried failure");
    expect(
      parseEvidence(result.error.partialObservation).normalized_result,
    ).toEqual(completed);
  });
});
