import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as inventory from "../../src/artifacts/inventory/scanCanonical.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { createApplicationMcpHarness } from "../fixtures/applicationMcpHarness.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { observeOutcome, phaseGate } from "../support/lifecycleHarness.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
}));

const steps = ["stat", "realpath", "access"] as const;
const serverSide = new Promise<never>(() => undefined);

it.for(steps)(
  "stops JavaScript path admission after cancelled %s",
  async (phase) => {
    const { client, session } = await createApplicationMcpHarness();
    const root = await createTestTempDirectory("rea-js-path-cancellation-");
    await fs.writeFile(join(root, "main.js"), "export const answer = 42;\n");
    const native = await vi.importActual<typeof fs>("node:fs/promises");
    const canonicalRoot = await native.realpath(root);
    const selected: (typeof steps)[number][] = [];
    const held = phaseGate();
    const inspect = async (step: (typeof steps)[number], path: unknown) => {
      if (path !== (step === "access" ? canonicalRoot : root)) return;
      selected.push(step);
      if (step === phase) await held.hold();
    };
    const metadata = vi
      .spyOn(fs, "stat")
      .mockImplementation(async (...args) => {
        const result = await native.stat(...args);
        await inspect("stat", args[0]);
        return result;
      });
    const resolve = vi
      .spyOn(fs, "realpath")
      .mockImplementation(async (...args) => {
        const result = await native.realpath(...args);
        await inspect("realpath", args[0]);
        return result;
      });
    const readable = vi
      .spyOn(fs, "access")
      .mockImplementation(async (...args) => {
        await native.access(...args);
        await inspect("access", args[0]);
      });
    const scan = vi.spyOn(inventory, "scanCanonicalArtifactInventoryInScope");
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const controller = new AbortController();
    const request = {
      name: "analyze_javascript_application",
      arguments: { input_path: root, format: "directory" },
    };
    const observed = observeToolCall(request.name, { kind: "none" });
    const pending = observeOutcome(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      await held.reached(pending, `selected path ${phase}`);
      controller.abort(new Error("cancel selected path admission"));
      await observed.cancelled(serverSide, "selected path cancellation");
      held.release();
      await observed.settled(serverSide, "selected path settlement");

      expect(await pending).toMatchObject({ ok: false });
      expect(selected).toEqual(steps.slice(0, steps.indexOf(phase) + 1));
      expect(scan).not.toHaveBeenCalled();
      expect(
        delivery.mock.calls.map(([error]) => projectAnalysisError(error)),
      ).toContainEqual(expect.objectContaining({ code: "cancelled" }));
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toEqual([]);
      await expect(client.ping()).resolves.toEqual({});
    } finally {
      controller.abort();
      held.release();
      await pending;
      observed.restore();
      delivery.mockRestore();
      scan.mockRestore();
      readable.mockRestore();
      resolve.mockRestore();
      metadata.mockRestore();
    }
    const retried = await client.callTool(request);
    expect(retried.isError).not.toBe(true);
    expect(parseEvidence(retried.structuredContent).operation).toBe(
      request.name,
    );
  },
);
