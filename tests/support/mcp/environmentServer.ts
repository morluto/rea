import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";

import {
  environmentStateServeFixture,
  writeEnvironmentServeFiles,
} from "../../fixtures/environmentServe.js";
import { timedCaptureEvidence } from "../../fixtures/analysisView.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { closedAfterTest } from "../closedAfterTest.js";
import type { TestProcesses } from "../process/processFixture.js";
import { startListeningProcess } from "./streamableHttpProcess.js";

type ServedStateDocument = {
  rea_state: {
    entities: Array<{ id: string; fields: Record<string, JsonValue> }>;
    [key: string]: unknown;
  };
};

export const serveCapturedEnvironment = async (
  processes: TestProcesses,
  rows: Parameters<typeof timedCaptureEvidence>[0],
) => {
  const fixture = environmentStateServeFixture(timedCaptureEvidence(rows));
  const files = await writeEnvironmentServeFiles(
    await createTestTempDirectory("rea-served-environment-"),
    fixture,
  );
  const { url } = await startListeningProcess(processes, [
    "environment-serve",
    files.manifestPath,
    "--evidence",
    files.capturePath,
    "--port",
    "0",
  ]);
  const rpc = async (method: string, params?: unknown) =>
    (
      await fetch(new URL("/agentenv", url.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      })
    ).json() as Promise<{
      result?: { parts?: Array<{ data: ServedStateDocument }> };
      error?: { code: number };
    }>;
  const client = closedAfterTest(
    new Client(
      { name: "environment-writes", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    ),
  );
  await client.connect(new StreamableHTTPClientTransport(url));
  const call = (
    name: string,
    args: Record<string, unknown>,
    toolDefinition?: Tool,
  ): Promise<CallToolResult> =>
    client.callTool(
      { name, arguments: args },
      toolDefinition === undefined ? undefined : { toolDefinition },
    );
  return {
    fixture,
    rpc,
    client,
    call,
    readState: async (): Promise<ServedStateDocument> => {
      const document = (await rpc("data/get")).result?.parts?.[0]?.data;
      if (document === undefined)
        throw new Error("Missing served state document");
      return document;
    },
    loadState: (data: unknown) =>
      rpc("data/add", { parts: [{ kind: "data", data }] }),
  };
};
