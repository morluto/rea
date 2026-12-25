import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { netTraceSchema } from "../../../src/domain/netTrace/netTrace.js";
import {
  eventBlock,
  exceptionThrownPayload,
  exceptionThrownType,
  metadataBlock,
  netTrace,
  traceStream,
} from "../../fixtures/netTrace.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

fileInspectionTest(
  "pages a saved .NET trace and summarizes it over MCP",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-nettrace-mcp-"),
      "app.nettrace",
    );
    await writeFile(path, netTrace(5));
    const paged = await client.callTool({
      name: "inspect_nettrace",
      arguments: { path, offset: 3, max_events: 1 },
    });
    expect(paged.isError, JSON.stringify(paged.content)).not.toBe(true);
    const evidence = parseEvidence(paged.structuredContent);
    const trace = netTraceSchema.parse(evidence.normalized_result);
    expect(trace.events.map(({ ordinal }) => ordinal)).toEqual([3]);
    expect(trace.page).toMatchObject({ total: 5, next_offset: 4 });
    expect(evidence.parameters).toEqual({ path, offset: 3, max_events: 1 });

    const summarized = await client.callTool({
      name: "inspect_nettrace",
      arguments: { path, detail: "summary" },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const view = analysisViewResultSchema.parse(
      parseEvidence(summarized.structuredContent).normalized_result,
    );
    expect(view).toMatchObject({
      kind: "summary",
      parent_operation: "inspect_nettrace",
      summary: {
        page: { total: 5 },
        providers: [{ events: 5 }],
        loss: { lost_events: 0 },
      },
    });
  },
);

fileInspectionTest(
  "decodes an opted-in runtime exception over MCP",
  async ({ client }) => {
    const path = join(
      await createTestTempDirectory("rea-nettrace-mcp-exception-"),
      "app.nettrace",
    );
    const payload = exceptionThrownPayload();
    await writeFile(
      path,
      traceStream([
        metadataBlock([exceptionThrownType]),
        eventBlock([{ sequence: 1, payload }]),
      ]),
    );
    const options = { path, max_exception_payload_bytes: payload.length };
    const result = await client.callTool({
      name: "inspect_nettrace",
      arguments: { ...options, detail: "complete" },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const evidence = parseEvidence(result.structuredContent);
    expect(evidence.parameters).toEqual(options);
    const trace = netTraceSchema.parse(evidence.normalized_result);
    expect(trace.events[0]?.exception_payload).toMatchObject({
      status: "decoded",
      exception_type: "System.InvalidOperationException",
      exception_message: "fixture café 🚦",
    });
    const summarized = await client.callTool({
      name: "inspect_nettrace",
      arguments: { ...options, detail: "summary" },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const view = analysisViewResultSchema.parse(
      parseEvidence(summarized.structuredContent).normalized_result,
    );
    expect(view).toMatchObject({
      kind: "summary",
      summary: {
        source_coverage: { payloads: { decoded: 1, unavailable: 0 } },
      },
    });
  },
);
