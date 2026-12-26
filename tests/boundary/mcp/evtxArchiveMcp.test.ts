import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evtxArchiveSchema } from "../../../src/domain/evtxArchive/evtxArchive.js";
import { evtxLog } from "../../fixtures/evtxLog.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

fileInspectionTest(
  "advertises inspect_evtx_archive offset and pages records over MCP",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_evtx_archive",
    );
    expect(advertised?.inputSchema.properties).toHaveProperty("offset");
    const root = await createTestTempDirectory("rea-evtx-mcp-");
    const path = join(root, "exported.evtx");
    await writeFile(path, evtxLog(5));
    const response = await client.callTool({
      name: "inspect_evtx_archive",
      arguments: { path, offset: 3, max_records: 1 },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    const archive = evtxArchiveSchema.parse(evidence.normalized_result);
    expect(
      archive.events.map((event) => [event.ordinal, event.event_record_id]),
    ).toEqual([[3, "4"]]);
    expect(archive.page).toEqual({
      offset: 3,
      limit: 1,
      returned: 1,
      total: 5,
      next_offset: 4,
    });
    expect(
      archive.diagnostics.map(({ code, message }) => [code, message]),
    ).toEqual([
      [
        "record-limit-reached",
        "Listed 1 of 5 records at max_records=1; repeat with offset=4 for the next records.",
      ],
    ]);
    expect(archive.source_coverage.status).toBe("complete-within-scope");
    expect(evidence.parameters).toEqual({ path, offset: 3, max_records: 1 });
  },
);
