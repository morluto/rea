import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };

const observation = (label: string, evidenceLinks: readonly string[] = []) =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_observation",
    parameters: { label },
    result: { label },
    evidenceLinks: [...evidenceLinks],
  });

const createRetainedSession = (records: readonly Evidence[]) => {
  const session = createTestBinarySession(() => {
    throw new Error("Evidence bundle selection must not start a provider");
  });
  for (const record of records)
    expect(session.recordEvidence(record).ok).toBe(true);
  return session;
};

const exportBundle = async (
  client: Awaited<ReturnType<typeof createApplicationMcpHarness>>["client"],
  arguments_: Record<string, unknown>,
) => {
  const exported = await client.callTool({
    name: "export_evidence_bundle",
    arguments: arguments_,
  });
  expect(exported.isError, JSON.stringify(exported)).not.toBe(true);
  return exported.structuredContent as {
    readonly result: {
      readonly path: string;
      readonly bytes: number;
      readonly records: number;
      readonly unknowns: number;
    };
  };
};

it("exports selected retained records and their linked closure without referring records or residual unknowns", async () => {
  const root = await createTestTempDirectory("rea-selected-evidence-export-");
  const leaf = observation("leaf");
  const middle = observation("middle", [leaf.evidence_id]);
  const selected = observation("selected", [middle.evidence_id]);
  const referring = observation("referring", [selected.evidence_id]);
  const session = createRetainedSession([leaf, middle, selected, referring]);
  const source = await createApplicationMcpHarness({ session });
  try {
    const unknown = await source.client.callTool({
      name: "record_unknown",
      arguments: {
        question: "Which observation does the selected record depend on?",
        severity: "medium",
        domain: "bundle-selection",
        supporting_evidence_ids: [selected.evidence_id],
        required_authority: null,
        required_confidence: "derived",
        required_environment: null,
        recommended_probes: [],
        relationships: [],
      },
    });
    expect(unknown.isError, JSON.stringify(unknown)).not.toBe(true);
    const mutationId = session.listUnknowns()[0]?.mutation_evidence_ids[0];
    expect(mutationId).toBeDefined();

    const fullPath = join(root, "full.json");
    const fullReceipt = await exportBundle(source.client, { path: fullPath });
    const fullBundle = parseEvidenceBundle(
      JSON.parse(await readFile(fullPath, "utf8")),
    );
    expect(fullBundle).toEqual(session.immutableEvidenceBundle());
    expect(fullReceipt.result).toMatchObject({
      path: fullPath,
      records: 5,
      unknowns: 1,
    });

    const selectedPath = join(root, "selected.json");
    const selectedReceipt = await exportBundle(source.client, {
      path: selectedPath,
      evidence_ids: [selected.evidence_id],
    });
    const selectedBundle = parseEvidenceBundle(
      JSON.parse(await readFile(selectedPath, "utf8")),
    );
    const expectedIds = [leaf, middle, selected]
      .map(({ evidence_id }) => evidence_id)
      .sort();
    expect(
      selectedBundle.records.map(({ evidence_id }) => evidence_id),
    ).toEqual(expectedIds);
    expect(selectedBundle.records).toEqual(
      expect.arrayContaining([leaf, middle, selected]),
    );
    expect(selectedBundle.unknowns).toEqual([]);
    expect(
      selectedBundle.records.map(({ evidence_id }) => evidence_id),
    ).not.toContain(referring.evidence_id);
    expect(
      selectedBundle.records.map(({ evidence_id }) => evidence_id),
    ).not.toContain(mutationId);
    for (const record of selectedBundle.records)
      for (const linkedId of record.evidence_links)
        expect(expectedIds).toContain(linkedId);
    expect(selectedReceipt.result).toMatchObject({
      path: selectedPath,
      records: 3,
      unknowns: 0,
    });

    const targetSession = createTestBinarySession(() => {
      throw new Error("Selected bundle import must not start a provider");
    });
    const target = await createApplicationMcpHarness({
      session: targetSession,
    });
    try {
      const imported = await target.client.callTool({
        name: "import_evidence_bundle",
        arguments: { path: selectedPath },
      });
      expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
      expect(imported.structuredContent).toMatchObject({
        result: { imported: 3, unknowns_added: 0, total: 3 },
      });
      const stored = await target.client.callTool({
        name: "get_evidence_bundle",
        arguments: {},
      });
      expect(stored.isError, JSON.stringify(stored)).not.toBe(true);
      expect(stored.structuredContent).toMatchObject({
        result: selectedBundle,
      });
      const links = await target.client.callTool({
        name: "get_evidence_bundle",
        arguments: {
          detail: "links",
          traversal: "retained-closure",
          link_status: "missing",
        },
      });
      expect(links.isError, JSON.stringify(links)).not.toBe(true);
      expect(links.structuredContent).toMatchObject({
        result: {
          links: { missing: 0 },
          retained_closure: "complete",
          rows: [],
        },
      });
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
});

it("includes a record shared by several selected records once", async () => {
  const root = await createTestTempDirectory("rea-selected-evidence-shared-");
  const shared = observation("shared");
  const first = observation("first", [shared.evidence_id]);
  const second = observation("second", [shared.evidence_id]);
  const session = createRetainedSession([shared, first, second]);
  const harness = await createApplicationMcpHarness({ session });
  try {
    const path = join(root, "shared.json");
    const receipt = await exportBundle(harness.client, {
      path,
      evidence_ids: [first.evidence_id, second.evidence_id],
    });
    const bundle = parseEvidenceBundle(
      JSON.parse(await readFile(path, "utf8")),
    );
    expect(bundle.records).toEqual(
      [shared, first, second].sort((left, right) =>
        left.evidence_id < right.evidence_id
          ? -1
          : left.evidence_id > right.evidence_id
            ? 1
            : 0,
      ),
    );
    expect(receipt.result).toMatchObject({ path, records: 3, unknowns: 0 });
  } finally {
    await harness.close();
  }
});

it("refuses an unretained evidence_ids entry as invalid_request without publishing", async () => {
  const root = await createTestTempDirectory("rea-selected-evidence-refusal-");
  const selected = observation("selected");
  const session = createRetainedSession([selected]);
  const harness = await createApplicationMcpHarness({ session });
  try {
    const missing = `ev_${"f".repeat(64)}`;
    const path = join(root, "refused.json");
    const response = await harness.client.callTool({
      name: "export_evidence_bundle",
      arguments: { path, evidence_ids: [selected.evidence_id, missing] },
    });
    const error = parseMcpToolError(response).error;
    expect(error).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        operation: "export_evidence_bundle",
        issues: [
          {
            path: ["evidence_ids", 1],
            reason: "invalid_value",
            message: expect.stringContaining(missing),
          },
        ],
      },
    });
    expect(error.recovery).toBeUndefined();
    expect(error.remediation.action).toContain("get_evidence_bundle");
    expect(error.remediation.action).not.toContain("Read the declared");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(session.immutableEvidenceBundle().records).toEqual([selected]);
  } finally {
    await harness.close();
  }
});

it("refuses a selected record whose linked dependency is not retained without publishing", async () => {
  const root = await createTestTempDirectory("rea-selected-evidence-links-");
  const missing = `ev_${"e".repeat(64)}`;
  const selected = observation("selected", [missing]);
  const session = createRetainedSession([selected]);
  const harness = await createApplicationMcpHarness({ session });
  try {
    const path = join(root, "refused.json");
    const response = await harness.client.callTool({
      name: "export_evidence_bundle",
      arguments: { path, evidence_ids: [selected.evidence_id] },
    });
    const error = parseMcpToolError(response).error;
    expect(error).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        operation: "export_evidence_bundle",
        issues: [
          {
            path: ["evidence_ids"],
            reason: "invalid_value",
            message: expect.stringContaining(missing),
          },
        ],
      },
    });
    expect(error.recovery).toBeUndefined();
    expect(error.remediation.action).toContain("import_evidence_bundle");
    expect(error.remediation.action).not.toContain("Read the declared");
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(session.immutableEvidenceBundle().records).toEqual([selected]);
  } finally {
    await harness.close();
  }
});

it.each([
  { label: "empty evidence_ids", evidenceIds: [], issuePath: ["evidence_ids"] },
  {
    label: "malformed evidence ID",
    evidenceIds: ["not-an-evidence-id"],
    issuePath: ["evidence_ids", 0],
  },
])(
  "refuses $label as invalid_request without publishing",
  async ({ evidenceIds, issuePath }) => {
    const root = await createTestTempDirectory("rea-selected-evidence-input-");
    const selected = observation("selected");
    const session = createRetainedSession([selected]);
    const harness = await createApplicationMcpHarness({ session });
    try {
      const path = join(root, "refused.json");
      const response = await harness.client.callTool({
        name: "export_evidence_bundle",
        arguments: { path, evidence_ids: evidenceIds },
      });
      const error = parseMcpToolError(response).error;
      expect(error).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        details: {
          operation: "export_evidence_bundle",
          issues: [expect.objectContaining({ path: issuePath })],
        },
      });
      expect(error.recovery).toEqual({
        kind: "inspect_input_contract",
        operation: "export_evidence_bundle",
      });
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(session.immutableEvidenceBundle().records).toEqual([selected]);
    } finally {
      await harness.close();
    }
  },
);
