import type { CallToolRequest, Client } from "@modelcontextprotocol/client";
import { expect, onTestFinished } from "vitest";
import { phaseArrival, settledCause } from "../lifecycleHarness.js";
import { observeToolCall } from "../mcpToolCallObserver.js";

export const cancelledToolCall = (
  client: Client,
  request: CallToolRequest["params"],
) => {
  const controller = new AbortController();
  const reason = new Error(`cancel ${request.name}`);
  const queued = phaseArrival();
  const observed = observeToolCall(request.name, { kind: "none" });
  onTestFinished(() => {
    controller.abort();
    observed.restore();
  });
  return {
    replies: observed.replies,
    cancelNextTurn: () => {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    },
    run: async (): Promise<void> => {
      const pending = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await queued.reached(pending, reason.message);
      expect(await pending).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(new Promise<never>(() => undefined), request.name);
      observed.restore();
    },
  };
};
