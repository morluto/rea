import { describe, expect, it } from "vitest";

import { err, ok } from "../../domain/result.js";
import type { KernelSymbols } from "../../domain/native/kernelSymbols.js";
import type { KernelSymbolsPort } from "../../ports/binaryDiagnostics/KernelSymbolsPort.js";
import { KernelSymbolsService } from "./KernelSymbolsService.js";

const report = (overrides: Partial<KernelSymbols> = {}): KernelSymbols => ({
  artifact: { path: "/tmp/vmlinux", sha256: "a".repeat(64), bytes: 100 },
  format: "kallsyms",
  status: "not_found",
  layout: null,
  tables: null,
  coverage: { symbols: { status: "partial", total: 0 } },
  page: { offset: 0, limit: 64, returned: 0, total: 0, next_offset: null },
  symbols: [],
  limitations: ["not found"],
  ...overrides,
});

const identity = { id: "recording", name: "recording", version: "1" };

const serve = (value: KernelSymbols) =>
  new KernelSymbolsService({
    identity,
    inspect: () => Promise.resolve(ok(value)),
  } satisfies KernelSymbolsPort);

describe("kernel symbols service", () => {
  it("accepts a report that agrees with the request", async () => {
    expect((await serve(report()).inspect({ path: "/tmp/vmlinux" })).ok).toBe(
      true,
    );
  });

  it.each([
    ["a located status with no tables", report({ status: "located" })],
    [
      "a total that disagrees with coverage",
      report({ page: { ...report().page, total: 2 } }),
    ],
    [
      "a page that starts elsewhere",
      report({ page: { ...report().page, offset: 5 } }),
    ],
  ])("rejects %s", async (_name, value) => {
    expect((await serve(value).inspect({ path: "/tmp/vmlinux" })).ok).toBe(
      false,
    );
  });

  it("passes a provider refusal through", async () => {
    const service = new KernelSymbolsService({
      identity,
      inspect: () => Promise.resolve(err(new Error("refused") as never)),
    });
    expect((await service.inspect({ path: "/tmp/vmlinux" })).ok).toBe(false);
    expect(true).toBe(true);
  });
});
