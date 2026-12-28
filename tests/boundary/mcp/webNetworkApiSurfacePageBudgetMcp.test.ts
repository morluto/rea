import { afterAll, expect, it } from "vitest";
import { createEvidence } from "../../../src/domain/evidence.js";
import { analysisViewCaptureFixture } from "../../fixtures/analysisView.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import {
  connectRetainedView,
  readViewPages,
} from "../../support/mcp/retainedViewPages.js";
import { PAGED_TEXTS } from "../../support/viewPages.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it("keeps every API surface origin across byte-bounded MCP pages", async () => {
  const capture = analysisViewCaptureFixture();
  const template = capture.records[0]!;
  const origins = PAGED_TEXTS.map(
    (_, index) => `https://s${String(index).padStart(2, "0")}.api.test`,
  );
  capture.records = origins.map((origin, ordinal) => ({
    ...template,
    ordinal,
    limitations: [],
    reported: {
      request: { method: "GET", url: `${origin}/${PAGED_TEXTS[ordinal]!}` },
      response: { status: 200, content: { mimeType: "application/json" } },
    },
  }));
  capture.total_records = capture.records.length;
  const parent = createEvidence(
    {
      path: capture.artifact.path,
      format: "file",
      sha256: capture.artifact.sha256 ?? "0".repeat(64),
    },
    { id: "api-surface-pages", name: "API surface", version: "1" },
    {
      predicateType: "rea.analysis",
      operation: "inspect_web_network_capture",
      parameters: { path: capture.artifact.path, sensitive_value_count: 0 },
      result: capture,
    },
  );
  const { client } = await connectRetainedView(parent, validation);
  const groups = await readViewPages(
    client,
    parent,
    { kind: "api-surface" },
    (page) => page.groups,
  );
  expect(groups.map(({ origin }) => origin)).toEqual(origins);
});
