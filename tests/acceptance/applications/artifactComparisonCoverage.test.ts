import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import {
  createEvidence,
  evidenceSubjectInput,
  parseEvidence,
} from "../../../src/domain/evidence.js";
import { inventoryEvidence } from "../../fixtures/inspectionInventoryEvidence.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const plist =
  '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>message</key><string>hello</string></dict></plist>\n';

cliTest(
  "compares a CLI inventory with an MCP inventory and refuses a tampered one",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-artifact-coverage-");
    const leftPath = join(root, "left.plist");
    const rightPath = join(root, "right.plist");
    await Promise.all([
      writeFile(leftPath, plist),
      writeFile(rightPath, plist),
    ]);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", leftPath, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const left = inventoryEvidence(inspected.json);
    const { call } = await connectLocalToolsMcp();
    const opened = await call("open_binary", { path: rightPath });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    const response = await call("inspect_artifact", {});
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const right = inventoryEvidence(response.structuredContent);
    const compared = await call("compare_artifacts", { left, right });
    expect(compared.isError, JSON.stringify(compared)).not.toBe(true);
    const equal = parseEvidence(compared.structuredContent);
    expect(equal.normalized_result).toMatchObject({
      status: "unchanged",
      summary: { unchanged: 1, unknown: 0 },
      changes: [],
    });
    const behavior = await call("find_changed_behavior", {
      comparisons: [equal],
    });
    expect(behavior.isError, JSON.stringify(behavior)).not.toBe(true);
    expect(behavior.structuredContent).toMatchObject({
      normalized_result: {
        behavior_status: "unknown",
        summary: { unresolved: 0 },
        findings: { items: [] },
        limitations: expect.arrayContaining([
          "No process comparison Evidence was supplied.",
        ]),
      },
    });
    const unknowns = await call("list_unknowns", {
      domain: "artifact-comparison",
    });
    expect(unknowns.isError, JSON.stringify(unknowns)).not.toBe(true);
    expect(unknowns.structuredContent).toMatchObject({
      result: { items: [], total: 0 },
    });

    const inventory = artifactInventoryResultSchema.parse(
      right.normalized_result,
    );
    const rejected = await call("compare_artifacts", {
      left,
      right: createEvidence(
        evidenceSubjectInput(right.subject),
        right.provider,
        {
          operation: "inventory_artifact",
          parameters: {},
          result: {
            ...inventory,
            manifest: {
              ...inventory.manifest,
              manifest_id: `agm_${"f".repeat(64)}`,
            },
          },
          confidence: "derived",
          authority: "shipped-artifact",
        },
      ),
    });
    expect(rejected.isError, JSON.stringify(rejected)).toBe(true);
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: { code: "evidence_integrity_mismatch" },
    });
  },
);
