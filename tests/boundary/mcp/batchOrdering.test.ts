import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";
import { ok } from "../../../src/domain/result.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { expect, it } from "vitest";
import { RequestTrackingMcpServer } from "../../../src/server/RequestTrackingMcpServer.js";
import { runOrderedBatchCalls } from "../../../src/cli/batchSession.js";
import { createDeferred } from "../../fixtures/binarySession.js";
import { OwnerCancellation } from "../../../src/domain/analysisErrorCore.js";
import {
  McpToolRequest,
  runMcpToolRequest,
} from "../../../src/server/McpToolRequest.js";
import { parseCancelledMcpDelivery } from "../../fixtures/mcpToolError.js";

it("waits for a timed-out handler's finalization before continuing", async () => {
  const finalizing = createDeferred<void>();
  const release = createDeferred<void>();
  const server = new RequestTrackingMcpServer({
    name: "batch-order",
    version: "1",
  });
  const events: string[] = [];
  server.registerTool("slow", {}, async (context) => {
    await new Promise<void>((resolve) =>
      context.mcpReq.signal.addEventListener("abort", () => resolve(), {
        once: true,
      }),
    );
    finalizing.resolve();
    await release.promise;
    events.push("settled");
    return { content: [] };
  });
  server.registerTool("next", {}, () => {
    events.push("next");
    return { content: [] };
  });
  const client = await linkFixtureClient(server, {
    name: "batch-order",
    version: "1",
  });
  try {
    const running = runOrderedBatchCalls({
      client,
      server,
      signal: new AbortController().signal,
      timeout: 100,
      continueOnError: true,
      calls: [
        { id: 1, tool: "slow", arguments: {} },
        { id: 2, tool: "next", arguments: {} },
      ],
      emit: async (record) => {
        events.push(`emit:${record.status}`);
      },
    });
    await finalizing.promise;
    expect(await server.drainRequests(0)).toBe(false);
    expect(events).toEqual([]);
    release.resolve();
    expect(await running).toBe(true);
    expect(events).toEqual(["settled", "emit:error", "next", "emit:ok"]);
  } finally {
    release.resolve();
    await client.close();
    await server.drainRequests();
    await server.close();
  }
});

it("observes cancellation scheduled at a record boundary before the next request", async () => {
  const controller = new AbortController();
  const server = new RequestTrackingMcpServer({
    name: "batch-cancel",
    version: "1",
  });
  let dispatched = 0;
  server.registerTool("read", {}, () => {
    dispatched++;
    return { content: [] };
  });
  const client = await linkFixtureClient(server, {
    name: "batch-cancel",
    version: "1",
  });
  try {
    const running = runOrderedBatchCalls({
      client,
      server,
      signal: controller.signal,
      timeout: 1000,
      continueOnError: true,
      calls: [1, 2].map((id) => ({ id, tool: "read", arguments: {} })),
      emit: async () => {
        setImmediate(() => controller.abort());
      },
    });
    await expect(running).rejects.toMatchObject({
      _tag: "AnalysisCancelledError",
    });
    expect(dispatched).toBe(1);
  } finally {
    await client.close();
    await server.drainRequests();
    await server.close();
  }
});

it("keeps local successes whole through scoped delivery while the wire still enforces its response budget", async () => {
  const value = {
    items: [{ question: "x".repeat(48 * 1024) }],
    total: 1,
    offset: 0,
    next_offset: null,
  };
  const contract = toolContract("list_unknowns");
  const delivery = (channel: "mcp" | "local") =>
    createToolResultDelivery(64 * 1024, {}, channel)
      .withNoTargetRecovery("Choose a target.")
      .withRetainedRecoveryTools({ page: false, exportBundle: false });
  const normal = await delivery("mcp").toCallToolResult(ok(value), contract);
  expect(normal.isError).toBe(true);
  const local = await delivery("local").toCallToolResult(ok(value), contract);
  expect(local).toEqual({
    structuredContent: { result: value },
    content: [],
    _meta: {
      provenance: { untrusted_content: true, source: "analysis_target" },
    },
  });
  const forwarded = [{ type: "text", text: "y".repeat(20 * 1024) }];
  const combined = await delivery("local").toForwardedToolResult(
    ok(value),
    contract,
    forwarded,
  );
  expect(combined).toEqual({ ...local, content: forwarded });
});

it("observes queued cancellation while measuring a forwarded screenshot", async () => {
  const contract = toolContract("start_build_computer");
  const delivery = createToolResultDelivery(1024 * 1024);
  const request = new McpToolRequest(1, contract.name);
  const dispatched = new Promise<void>((resolve) => {
    setImmediate(() => {
      request.cancel(OwnerCancellation.ownerClosed);
      resolve();
    });
  });
  try {
    const result = await runMcpToolRequest(request, () =>
      delivery.toForwardedToolResult(ok({ computer_id: "fixture" }), contract, [
        {
          type: "image",
          mimeType: "image/png",
          data: "A".repeat(768 * 1024),
        },
      ]),
    );
    parseCancelledMcpDelivery(result);
  } finally {
    await dispatched;
  }
});
