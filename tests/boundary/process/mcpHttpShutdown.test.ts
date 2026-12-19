import { once } from "node:events";
import { describe, expect } from "vitest";

import { MCP_SHUTDOWN_FAILED } from "../../../src/main/messages.js";
import { rawHttpRequest } from "../../support/http/rawRequest.js";
import { startMcpHttpProcess } from "../../support/mcp/streamableHttpProcess.js";
import { processTest } from "../../support/process/processFixture.js";

const shutdownSignals: readonly (readonly [NodeJS.Signals, number])[] = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
];

describe.skipIf(process.platform === "win32")("rea mcp --http shutdown", () => {
  for (const [signal, status] of shutdownSignals)
    processTest(
      `releases the listener and exits ${String(status)} on ${signal}`,
      async ({ processes }) => {
        const started = await startMcpHttpProcess(processes);
        const before = await rawHttpRequest(started.url);
        expect(before.status).toBe(406);
        started.child.kill(signal);
        const [code, signalCode] = await once(started.child, "close");
        expect(code).toBe(status);
        expect(signalCode).toBeNull();
        expect(started.stderr()).not.toContain(MCP_SHUTDOWN_FAILED);
        await expect(rawHttpRequest(started.url)).rejects.toMatchObject({
          code: "ECONNREFUSED",
        });
      },
    );

  processTest(
    "exits with the signal status when the signal lands as startup completes",
    async ({ processes }) => {
      const started = await startMcpHttpProcess(processes);
      const [signal, status] = shutdownSignals[0]!;
      started.child.kill(signal);
      const [code, signalCode] = await once(started.child, "close");
      expect(code).toBe(status);
      expect(signalCode).toBeNull();
      expect(started.stderr()).not.toContain(MCP_SHUTDOWN_FAILED);
    },
  );
});
