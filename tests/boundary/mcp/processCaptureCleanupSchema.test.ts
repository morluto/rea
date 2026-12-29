import { providerlessMcp } from "../../support/mcp/providerlessMcp.js";
import { afterAll, expect, it } from "vitest";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { emptyProcessCapture } from "../../../src/domain/process/processCapture.fixture.js";
import { parseProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";
import { createProcessCaptureEvidence } from "../../../src/application/process/ProcessEvidence.js";
import { processScenarioSchema } from "../../../src/domain/process/processScenario.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it("advertises quiesced cleanup intervention without rejecting saved captures", async () => {
  const { client } = await providerlessMcp();
  const schemas = await advertisedMcpToolSchemas(
    client,
    "capture_process_scenario",
    validation.assertions,
  );
  const saved = emptyProcessCapture();
  const scenario = processScenarioSchema.parse({
    executable: "fixture-program",
  });
  const intervened = parseProcessCapture({
    ...saved,
    settlement: { ...saved.settlement, cleanup_outcome: "cleaned" },
    residual_unknowns: [
      { scope: "process", reason: "Fixture cleanup intervention" },
    ],
  });
  for (const capture of [saved, intervened]) {
    const evidence = createProcessCaptureEvidence(scenario, capture);
    expect(
      schemas.ajv.validate(schemas.outputSchema, evidence),
      JSON.stringify(schemas.ajv.errors),
    ).toBe(true);
  }
  const evidence = createProcessCaptureEvidence(scenario, intervened);
  expect(
    schemas.ajv.validate(schemas.outputSchema, {
      ...evidence,
      normalized_result: {
        ...intervened,
        settlement: { ...intervened.settlement, cleanup_outcome: "invented" },
      },
    }),
  ).toBe(false);
});
