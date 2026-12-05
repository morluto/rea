import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { otlpTraceCommandFields } from "../../../src/cli/otlpTraceCommand.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const trace = { resourceSpans: [] };

describe("otlp trace command fields", () => {
  it("spells the input encoding --trace-format, leaving --format for output", () => {
    const fields = otlpTraceCommandFields();
    expect(fields.format.name).toBe("traceFormat");
    expect(fields.format.description).toContain("OTLP JSON");
  });
});

cliTest(
  "inspect-otlp-trace accepts --trace-format and rejects --format as an input encoding",
  async ({ cli }) => {
    const workspace = await createTestTempDirectory("rea-otlp-trace-cli-");
    const path = join(workspace, "trace.json");
    await writeFile(path, JSON.stringify(trace));
    const accepted = await cli.run({
      arguments: ["inspect-otlp-trace", path, "--trace-format", "otlp-json"],
    });
    expect(accepted.exitCode).toBe(0);
    const outputAsInput = await cli.run({
      arguments: ["inspect-otlp-trace", path, "--format", "otlp-json"],
    });
    expect(outputAsInput.exitCode).not.toBe(0);
    expect(outputAsInput.stdout).toContain("INVALID_OUTPUT_VALUE");
    expect(outputAsInput.stdout).toContain("Expected one of: toon, json, yaml");
  },
);
