import { InMemoryTransport } from "@modelcontextprotocol/client";
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCErrorResponse,
  type JSONRPCResultResponse,
} from "@modelcontextprotocol/server";
import { setImmediate } from "node:timers/promises";
import { vi } from "vitest";

import { ErrorEvidenceTransport } from "../../src/server/ErrorEvidenceTransport.js";
import type { RequestTrackingMcpServer } from "../../src/server/RequestTrackingMcpServer.js";
import { McpToolRequest } from "../../src/server/McpToolRequest.js";
import { phaseArrival, phaseGate } from "./lifecycleHarness.js";

export type HeldToolCallMessage =
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "progress";
      readonly matches: (message: string) => boolean;
    }
  | {
      readonly kind: "reply";
    };

export type ObservedReplyFrame = JSONRPCResultResponse | JSONRPCErrorResponse;

export interface ObservedToolCall {
  reached(operation: Promise<unknown>, boundary: string): Promise<string>;
  cancelled(operation: Promise<unknown>, boundary: string): Promise<void>;
  replySent(operation: Promise<unknown>, boundary: string): Promise<void>;
  settled(operation: Promise<unknown>, boundary: string): Promise<void>;
  readonly progress: readonly string[];
  readonly replies: readonly ObservedReplyFrame[];
  release(): void;
  restore(): void;
}

export const observeToolCall = (
  tool: string,
  held: HeldToolCallMessage,
): ObservedToolCall => {
  const gate = phaseGate<string>();
  const cancellation = phaseArrival();
  const reply = phaseArrival();
  const handled = phaseArrival();
  const writes: Promise<unknown>[] = [];
  const progress: string[] = [];
  const replies: ObservedReplyFrame[] = [];
  const originalSend = InMemoryTransport.prototype.send;
  let requestId: string | number | undefined;
  let progressToken: string | number | undefined;
  let holding = false;
  const finishHandler = McpToolRequest.prototype.finishHandler;
  const handler = vi
    .spyOn(McpToolRequest.prototype, "finishHandler")
    .mockImplementation(function (this: McpToolRequest) {
      finishHandler.call(this);
      if (requestId !== undefined && this.id === requestId) handled.arrive();
    });
  const offer = ErrorEvidenceTransport.prototype.send;
  const offered = vi
    .spyOn(ErrorEvidenceTransport.prototype, "send")
    .mockImplementation(function (
      this: ErrorEvidenceTransport,
      message,
      options,
    ) {
      const writing = offer.call(this, message, options);
      if (
        requestId !== undefined &&
        (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
        message.id === requestId
      )
        writes.push(writing.catch(() => undefined));
      return writing;
    });
  const spy = vi
    .spyOn(InMemoryTransport.prototype, "send")
    .mockImplementation(async function (
      this: InMemoryTransport,
      message,
      options,
    ) {
      if (
        requestId === undefined &&
        isJSONRPCRequest(message) &&
        message.method === "tools/call" &&
        message.params?.["name"] === tool
      ) {
        requestId = message.id;
        const meta = message.params["_meta"];
        if (
          typeof meta === "object" &&
          meta !== null &&
          "progressToken" in meta
        )
          progressToken = meta.progressToken as string | number;
        await originalSend.call(this, message, options);
        return;
      }
      if (
        requestId !== undefined &&
        (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
        message.id === requestId
      ) {
        if (held.kind === "reply" && !holding) {
          holding = true;
          await gate.hold("reply");
        }
        await originalSend.call(this, message, options);
        replies.push(message);
        reply.arrive();
        return;
      }
      await originalSend.call(this, message, options);
      if (requestId === undefined || !isJSONRPCNotification(message)) return;
      if (
        message.method === "notifications/cancelled" &&
        message.params?.["requestId"] === requestId
      )
        cancellation.arrive();
      if (
        message.method === "notifications/progress" &&
        progressToken !== undefined &&
        message.params?.["progressToken"] === progressToken
      ) {
        const text = message.params["message"];
        if (typeof text !== "string") return;
        progress.push(text);
        if (held.kind === "progress" && !holding && held.matches(text)) {
          holding = true;
          await gate.hold(text);
        }
      }
    });
  return {
    reached: gate.reached,
    cancelled: (operation, boundary) =>
      cancellation.reached(operation, boundary),
    replySent: (operation, boundary) => reply.reached(operation, boundary),
    settled: async (operation, boundary) => {
      await handled.reached(operation, boundary);
      await setImmediate();
      await Promise.all(writes);
    },
    progress,
    replies,
    release: () => gate.release(),
    restore: () => {
      gate.release();
      spy.mockRestore();
      handler.mockRestore();
      offered.mockRestore();
    },
  };
};

export const observeTrackedToolCall = (
  server: RequestTrackingMcpServer,
  tool: string,
) => {
  server.enableRequestTracking();
  const observed = observeToolCall(tool, { kind: "none" });
  return {
    replies: observed.replies,
    cancelled: (boundary: string) =>
      observed.cancelled(server.drainRequests(), boundary),
    settled: (boundary: string) =>
      observed.settled(server.drainRequests(), boundary),
    async restore() {
      await server.drainRequests();
      observed.restore();
    },
  };
};
