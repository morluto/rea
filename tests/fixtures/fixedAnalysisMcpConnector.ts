import type { AnalysisOperationPort } from "../../src/ports/AnalysisProvider.js";
import { createServer } from "../../src/server/createServer.js";
import { connectFixtureClient } from "../support/mcp/mcpFixture.js";

export const fixedAnalysisMcpConnector =
  (resources: Parameters<typeof connectFixtureClient>[2], name: string) =>
  async (analysis: AnalysisOperationPort) =>
    connectFixtureClient(
      createServer({ kind: "fixed", analysis }),
      { name, version: "1.0.0" },
      resources,
    );
