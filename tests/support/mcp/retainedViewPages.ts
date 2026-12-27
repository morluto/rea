import type { Client } from "@modelcontextprotocol/client";
import { expect } from "vitest";

import {
  analysisViewResultSchema,
  type AnalysisViewResult,
} from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import {
  createApplicationMcpHarness,
  type ApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import type { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { collectViewPages, type ViewPage } from "../viewPages.js";

export const connectRetainedView = async (
  parent: Evidence,
  schemaValidator: ReturnType<typeof createMcpSchemaValidation>,
): Promise<ApplicationMcpHarness> => {
  const harness = await createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error("Selected views must not start a deep provider");
    }),
    schemaValidator,
  });
  expect(harness.session.recordEvidence(parent).ok).toBe(true);
  return harness;
};

export const readViewPages = async <
  Kind extends AnalysisViewResult["kind"],
  Row,
>(
  client: Client,
  parent: Pick<Evidence, "evidence_id">,
  view: Readonly<Record<string, unknown>> & { readonly kind: Kind },
  rowsOf: (page: ViewPage<Kind>) => readonly Row[],
): Promise<Row[]> => {
  const pages = collectViewPages<Row>();
  let offset: number | null = 0;
  while (offset !== null) {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { ...view, offset, limit: 64 },
      },
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const page = analysisViewResultSchema.parse(
      parseEvidence(reply.structuredContent).normalized_result,
    );
    expect(page).toMatchObject({
      kind: view.kind,
      parent_evidence_id: parent.evidence_id,
    });
    offset = pages.add(page, rowsOf(page as ViewPage<Kind>));
  }
  return pages.finish();
};
