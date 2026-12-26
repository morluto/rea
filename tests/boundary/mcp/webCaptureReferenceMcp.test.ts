import { expect, it, onTestFinished } from "vitest";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { listedEvidenceCaller } from "../../support/mcp/listedEvidenceCaller.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { consoleEvents } from "../../fixtures/fakeCdpBrowserEvents.js";

const connect = async (
  environment: Readonly<Record<string, string | undefined>> = process.env,
) => {
  const browser = await startFakeCdpBrowser({
    commandEvents: consoleEvents(400),
  });
  onTestFinished(() => browser.close());
  const { client } = await createApplicationMcpHarness({
    serverOptions: {
      browserObservation: new CdpBrowserProvider(),
      environment,
    },
    testDelivery: "budgeted",
  });
  const { call, reply } = await listedEvidenceCaller(client);
  const page = {
    ...browser.approvedPage,
    observation_ms: 0,
  };
  return { call, reply, page };
};

const retained = (evidence_id: string | undefined) => {
  if (evidence_id === undefined) throw new Error("Expected an Evidence ID");
  return { kind: "retained-evidence", evidence_id };
};

it("compares retained captures named by summary or complete Evidence ID", async () => {
  const { call, page } = await connect();
  const before = await call("inspect_web_page", page);
  const after = await call("inspect_web_page", page);
  expect(before.operation).toBe("inspect_analysis_view");
  const beforeParent = before.evidence_links[0];
  const afterParent = after.evidence_links[0];

  const compared = await call("compare_web_captures", {
    max_response_match_work: 123,
    before: { inspection: retained(before.evidence_id) },
    after: { inspection: retained(afterParent) },
  });
  expect(compared).toMatchObject({
    operation: "compare_web_captures",
    normalized_result: {
      response_matching: { work_limit: 123, source: "parameter" },
    },
    evidence_links: [beforeParent, afterParent],
  });
});

it("compares referenced captures exactly as the same captures inline", async () => {
  const { call, page } = await connect();
  const before = await call("inspect_web_page", {
    ...page,
    detail: "complete",
  });
  expect(before).toMatchObject({ operation: "inspect_web_page" });
  expect(before.parameters).not.toHaveProperty("detail");
  const after = await call("inspect_web_page", { ...page, detail: "complete" });
  const inline = await call("compare_web_captures", {
    before: { inspection: before.normalized_result },
    after: { inspection: after.normalized_result },
  });
  const referenced = await call("compare_web_captures", {
    before: { inspection: retained(before.evidence_id) },
    after: { inspection: retained(after.evidence_id) },
  });
  expect(referenced.normalized_result).toEqual(inline.normalized_result);
  expect(inline.normalized_result).toMatchObject({
    response_matching: { source: "default", limited: false, recovery: null },
  });
  expect(referenced.parameters).toEqual(inline.parameters);
  expect(inline.evidence_links).toEqual([]);
  expect(referenced.evidence_links).toEqual([
    before.evidence_id,
    after.evidence_id,
  ]);
});

it("refuses a reference to other Evidence or to nothing retained", async () => {
  const { call, reply, page } = await connect();
  const capture = await call("inspect_web_page", {
    ...page,
    detail: "complete",
  });
  const targets = await call("list_browser_targets", {
    cdp_endpoint: page.cdp_endpoint,
  });

  const foreign = await reply("compare_web_captures", {
    before: { inspection: retained(targets.evidence_id) },
    after: { inspection: retained(capture.evidence_id) },
  });
  expect(foreign.isError).toBe(true);
  expect(JSON.stringify(foreign.content)).toContain(
    "Select retained inspect_web_page Evidence or its inspect_analysis_view summary",
  );

  const missing = await reply("compare_web_captures", {
    before: { inspection: retained(`ev_${"0".repeat(64)}`) },
    after: { inspection: retained(capture.evidence_id) },
  });
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).toContain(`ev_${"0".repeat(64)}`);
});

it("names retained references when inline captures exceed the input allowance", async () => {
  const { call, reply, page } = await connect({
    ...process.env,
    REA_MCP_MAX_INPUT_ELEMENTS: "1024",
  });
  const capture = await call("inspect_web_page", {
    ...page,
    detail: "complete",
  });
  const refused = await reply("compare_web_captures", {
    before: { inspection: capture.normalized_result },
    after: { inspection: capture.normalized_result },
  });
  const { error } = parseMcpToolError(refused);
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: { reported_limits: { max_input_elements: 1024 } },
    remediation: { action: expect.stringContaining("retained-evidence") },
  });
  const referenced = await call("compare_web_captures", {
    before: { inspection: retained(capture.evidence_id) },
    after: { inspection: retained(capture.evidence_id) },
  });
  expect(referenced.operation).toBe("compare_web_captures");
});
