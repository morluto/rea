import { parseEvidence } from "../../domain/evidence.js";
import { expect, it } from "vitest";
import { DevicetreeService } from "./DevicetreeService.js";
import { DEVICETREE_PROVIDER } from "../../domain/investigationProviders.js";
import type { Devicetree } from "../../domain/firmware/devicetree.js";
import { ok } from "../../domain/result.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
const report = (): Devicetree => ({
  artifact: { path: "/board.dtb", bytes: 128, sha256: "a".repeat(64) },
  header: {
    magic: 0xd00dfeed,
    totalsize: 128,
    off_dt_struct: 56,
    off_dt_strings: 100,
    off_mem_rsvmap: 40,
    version: 17,
    last_comp_version: 16,
    boot_cpuid_phys: 0,
    size_dt_strings: 6,
    size_dt_struct: 44,
  },
  reservations: [],
  nodes: [
    {
      path: "/",
      parent: null,
      offset: 56,
      properties: [
        {
          name: "model",
          offset: 76,
          bytes: 2,
          hex: "6100",
          truncated: false,
          derived: {
            confidence: "derived",
            strings: ["a"],
            cells: null,
            reg: null,
          },
        },
      ],
    },
  ],
  references: [],
  summary: {
    confidence: "derived",
    compatible: null,
    model: "a",
    bootargs: null,
    stdout_path: null,
    aliases: [],
  },
  coverage: { status: "complete", examined_nodes: 1, examined_properties: 1 },
  limitations: [],
});

it("rejects provider output whose trailing byte count contradicts the artifact", async () => {
  const invalid = report();
  invalid.artifact.bytes = invalid.header.totalsize + 16;
  invalid.coverage = {
    status: "partial",
    examined_nodes: invalid.coverage.examined_nodes,
    examined_properties: invalid.coverage.examined_properties,
    trailing_bytes: 4,
  };
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: async () => ok(invalid),
  });
  const result = await service.inspect({ path: "/board.dtb" });
  if (result.ok) throw new Error("Expected invalid provider output");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
});

it("validates caller paths before invoking the provider", async () => {
  let calls = 0;
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: () => {
      calls++;
      return Promise.resolve(ok(report()));
    },
  });
  const result = await service.inspect({ path: "relative.dtb" });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisInputError);
  expect(calls).toBe(0);
});
it("retains a completed observation when the caller cancels as the provider completes", async () => {
  const controller = new AbortController();
  const reason = { request: "late Devicetree cancellation" };
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: () => {
      controller.abort(reason);
      return Promise.resolve(ok(report()));
    },
  });
  const result = await service.inspect(
    { path: "/board.dtb" },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected late cancellation");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
  expect(parseEvidence(result.error.partialObservation)).toMatchObject({
    operation: "inspect_devicetree",
    normalized_result: report(),
  });
});
it("keeps invalid provider output primary when the caller also cancels", async () => {
  const controller = new AbortController();
  const invalid = report();
  invalid.coverage.examined_nodes++;
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: async () => {
      controller.abort(new Error("later caller cancellation"));
      return ok(invalid);
    },
  });
  const result = await service.inspect(
    { path: "/board.dtb" },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected invalid provider output");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
  expect(result.error.partialObservation).toBeUndefined();
});
