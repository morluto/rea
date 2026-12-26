import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  expectKeyedArchivePrototypeKeys,
  keyedArchivePrototypeKeyFixture,
} from "../../fixtures/keyedArchivePrototypeKeys.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";

cliTest(
  "compiled CLI and MCP decode formatted XML prototype keys",
  async ({ cli }) => {
    const fixture = await keyedArchivePrototypeKeyFixture();
    const output = await cli.run({
      arguments: ["inspect-keyed-archive", fixture.path, "--json"],
      environment: { REA_LOG_LEVEL: "silent", REA_ANALYSIS_PROVIDER: "auto" },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliResult = parseEvidence(output.json).normalized_result;
    expectKeyedArchivePrototypeKeys(cliResult, fixture.digest);

    const { call } = await connectLocalToolsMcp();
    const opened = await call("open_binary", { path: fixture.path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const mcp = await call("inspect_keyed_archive", {});
    expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
    const mcpResult = parseEvidence(mcp.structuredContent).normalized_result;
    expectKeyedArchivePrototypeKeys(mcpResult, fixture.digest);
    expect(mcpResult).toEqual(cliResult);
  },
);
