import { once } from "node:events";
import { describe, expect } from "vitest";

import { MCP_SHUTDOWN_FAILED } from "../../../src/main/messages.js";
import { rawHttpRequest } from "../../support/http/rawRequest.js";
import { startMcpHttpProcess } from "../../support/mcp/streamableHttpProcess.js";
import { processTest } from "../../support/process/processFixture.js";

describe.skipIf(process.platform === "win32")("rea mcp --http shutdown", () => {
  for (const { signal, status, served } of [
    { signal: "SIGTERM", status: 143, served: false },
    { signal: "SIGINT", status: 130, served: true },
  ] as const)
    processTest(
      `releases the listener and exits ${String(status)} on ${signal} ${served ? "after serving a request" : "as startup completes"}`,
      async ({ processes }) => {
        const started = await startMcpHttpProcess(processes);
        if (served)
          expect((await rawHttpRequest(started.url)).status).toBe(406);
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
});
