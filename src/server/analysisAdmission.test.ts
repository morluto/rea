import { expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { ok } from "../domain/result.js";
import { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import { createToolResultDelivery } from "./toolResult.js";
import { withAdmittedAnalysis } from "./analysisAdmission.js";
import { runAdmittedToolOperation } from "./admittedToolOperation.js";

const runningSession = () =>
  ({
    withAdmittedAnalysis: (
      _operation: string,
      _signal: AbortSignal | undefined,
      run: (analysis: AnalysisOperationPort) => Promise<unknown>,
    ) => run({} as AnalysisOperationPort).then((value) => ok(value)),
  }) as unknown as BinarySessionPort;

it("delivers a tagged AnalysisError thrown by admitted work as its structured projection", async () => {
  const server = new EvidenceMcpServer(
    { name: "admitted-throw", version: "1" },
    { capabilities: {} },
    undefined,
    createToolResultDelivery(4096),
  );
  const admission = withAdmittedAnalysis({
    kind: "session",
    session: runningSession(),
  });
  server.registerTool(
    "admitted_throw",
    { inputSchema: z.strictObject({}) },
    async (_input, context) =>
      runAdmittedToolOperation(
        server,
        admission,
        "admitted_throw",
        context.mcpReq.signal,
        async () => {
          throw new AnalysisOutputError(
            "admitted_throw",
            "the provider returned unreadable output",
            { remediationAction: "Choose a complete provider report." },
          );
        },
      ),
  );
  const client = new Client(
    { name: "admitted-throw-client", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const serving = serveStdio(() => server, { transport: serverTransport });
  try {
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: "admitted_throw",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    const text = result.content.find((block) => block.type === "text");
    expect(
      text?.type === "text" ? JSON.parse(text.text) : undefined,
    ).toMatchObject({
      error: {
        code: "unreadable_output",
        details: {
          operation: "admitted_throw",
          reason: "the provider returned unreadable output",
        },
        remediation: { action: "Choose a complete provider report." },
      },
    });
  } finally {
    await Promise.all([client.close(), serving.close()]);
  }
});

it("returns a tagged AnalysisError from a fixed analysis source as a Result", async () => {
  const admission = withAdmittedAnalysis({
    kind: "fixed",
    analysis: {} as AnalysisOperationPort,
  });
  const failure = new AnalysisOutputError(
    "fixed_tool",
    "the provider returned unreadable output",
  );
  const outcome = await admission("fixed_tool", undefined, async () => {
    throw failure;
  });
  expect(outcome.ok ? undefined : outcome.error).toBe(failure);
});

it("still propagates an untagged exception from admitted work", async () => {
  const admission = withAdmittedAnalysis({
    kind: "fixed",
    analysis: {} as AnalysisOperationPort,
  });
  await expect(
    admission("fixed_tool", undefined, async () => {
      throw new Error("unexpected failure");
    }),
  ).rejects.toThrow("unexpected failure");
});
