import { describe, expect, it } from "vitest";

import { otlpTraceCommandFields } from "../../../src/cli/otlpTraceCommand.js";

describe("otlp trace command fields", () => {
  it("spells the input encoding --trace-format, leaving --format for output", () => {
    const fields = otlpTraceCommandFields();
    expect(fields.format.name).toBe("traceFormat");
    expect(fields.format.description).toContain("OTLP JSON");
  });
});
