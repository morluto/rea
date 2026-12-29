import { expect, it } from "vitest";
import { DevicetreeService } from "./DevicetreeService.js";
import { DEVICETREE_PROVIDER } from "../../domain/investigationProviders.js";
import { inspectDevicetreeInputSchema } from "../../domain/firmware/devicetree.js";
import { parseDevicetree } from "../../domain/firmware/devicetreeParser.js";
import {
  devicetreeFixture,
  dtString,
} from "../../domain/firmware/devicetree.fixture.js";
import { createHash } from "node:crypto";
import { ok } from "../../domain/result.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";

const path = "/board.dtb";
const tree = devicetreeFixture({
  name: "",
  properties: { model: dtString("a") },
});
const report = (bytes = tree) =>
  parseDevicetree(
    bytes,
    {
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    inspectDevicetreeInputSchema.parse({ path }),
  ).report;

it("rejects provider output whose trailing byte count contradicts the artifact", async () => {
  const partial = report(Buffer.concat([tree, Buffer.alloc(16)]));
  partial.coverage.trailing_bytes = 4;
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: async () => ok(partial),
  });
  const input = { path, max_nodes: 1, max_properties: 1 };
  const result = await service.inspect(input);
  if (result.ok) throw new Error("Expected invalid provider output");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
  partial.coverage.trailing_bytes = 16;
  const corrected = await service.inspect(input);
  if (!corrected.ok) throw corrected.error;
  expect(corrected.value.normalized_result).toEqual(partial);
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

it("rejects a report whose node count contradicts its nodes", async () => {
  const invalid = report();
  invalid.coverage.examined_nodes++;
  const service = new DevicetreeService({
    identity: DEVICETREE_PROVIDER,
    inspect: async () => ok(invalid),
  });
  expect(await service.inspect({ path })).toMatchObject({
    ok: false,
    error: expect.any(AnalysisOutputError),
  });
});
