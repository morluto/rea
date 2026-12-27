import { describe, expect, it } from "vitest";

import { createJebAnalysisService } from "../ProviderOperationServices.js";
import type { JebAnalysisPort } from "../../ports/jeb/JebAnalysisPort.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { err, ok } from "../../domain/result.js";

const identity = { id: "jeb", name: "JEB", version: "5.48.0" } as const;

const port: JebAnalysisPort = {
  async inspectAvailability() {
    throw new Error("Unexpected availability probe");
  },
  async close() {},
  async execute() {
    throw new Error("Unexpected provider execution");
  },
};

describe("JebAnalysisService admission", () => {
  it("rejects malformed input before any provider call", async () => {
    const service = createJebAnalysisService(port);
    const result = await service.execute("list_jeb_units", {
      count: 101,
      index: -1,
      parent_unit_path: "",
    });
    if (result.ok) throw new Error("Expected invalid input");
    if (!(result.error instanceof AnalysisInputError)) throw result.error;
    expect(result.error.issues).toContainEqual({
      path: ["parent_unit_path"],
      reason: "out_of_range",
      minimum: 1,
    });
  });

  it("returns cancellation without provider effects when already aborted", async () => {
    const service = createJebAnalysisService(port);
    const result = await service.execute(
      "inspect_jeb_client",
      {},
      { signal: AbortSignal.abort() },
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.any(AnalysisCancelledError),
    });
  });

  it("records observed list defaults and distinguishes derived decompilation", async () => {
    const requests: unknown[] = [];
    const service = createJebAnalysisService({
      ...port,
      async execute(request) {
        requests.push(request);
        return ok(
          createAnalysisExecution({ observed: true }, identity, {
            limitations: ["engine-side analysis"],
          }),
        );
      },
    });
    const page = { index: 0, count: 100 };
    const item = { item_address: "LExample;", item_kind: "type" };
    const list = await service.execute("list_jeb_units", {});
    const decompiled = await service.execute("decompile_jeb_item", { ...item });
    expect(requests).toEqual([
      { operation: "list_jeb_units", input: page },
      { operation: "decompile_jeb_item", input: item },
    ]);
    if (!list.ok) throw list.error;
    expect(list.value.parameters).toEqual(page);
    expect(list.value.normalized_result).toEqual({ observed: true });
    expect(list.value.provider).toEqual(identity);
    expect(list.value.confidence).toBe("observed");
    expect(list.value.limitations).toContain("engine-side analysis");
    expect(decompiled).toMatchObject({
      ok: true,
      value: { parameters: item, confidence: "derived" },
    });
  });
  it("preserves provider failure reasons", async () => {
    const cause = new Error("Project closed");
    const failure = new AnalysisCancelledError("open_jeb_project", { cause });
    const service = createJebAnalysisService({
      ...port,
      execute: async () => err(failure),
    });
    const result = await service.execute("open_jeb_project", {
      path: "/tmp/Example.apk",
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(cause);
  });
});
