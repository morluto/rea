import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  nativeUiEvidence,
  nativeUiScenario,
} from "../../fixtures/nativeUiScenario.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "reads recorded native UI steps from the same Evidence file through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-native-ui-views-");
    const path = join(root, "native-ui-evidence.json");
    const parent = nativeUiEvidence(nativeUiScenario(20, 100));
    await writeFile(path, JSON.stringify(parent));
    const call = await cli.sharedMcpCall!();
    for (const view of [
      { kind: "summary" },
      { kind: "native-ui-scenario", offset: 0, limit: 10 },
    ]) {
      const request = { source: { kind: "evidence-file", path }, view };
      const output = await cli.run({
        arguments: ["inspect-analysis-view", JSON.stringify(request), "--json"],
      });
      expect(output.exitCode, output.stderr || output.stdout).toBe(0);
      const evidence = parseEvidence(output.json);
      const response = await call("inspect_analysis_view", request);
      expect(response.isError).not.toBe(true);
      const mcp = parseEvidence(response.structuredContent);
      expect(mcp.evidence_id).toBe(evidence.evidence_id);
      expect(mcp.normalized_result).toEqual(evidence.normalized_result);
      expect(mcp.subject).toEqual(parent.subject);
      expect(evidence.subject).toEqual(parent.subject);
      expect(evidence).toMatchObject({
        authority: parent.authority,
        environment: parent.environment,
        evidence_links: [parent.evidence_id],
        normalized_result: {
          kind: view.kind,
          artifact: { path: "/private/WindowApp", sha256: "a".repeat(64) },
          parent_evidence_id: parent.evidence_id,
          parent_digest: parent.evidence_id.slice(3),
          ...(view.kind === "summary"
            ? {
                summary: {
                  steps: { total: 20, completed: 20 },
                  first_incomplete_step_index: null,
                },
              }
            : {
                coverage: {
                  total: 20,
                  examined: 10,
                  next_offset: 10,
                  exhausted: false,
                },
              }),
        },
      });
      expect(JSON.stringify(evidence)).not.toMatch(
        /Private window|Private input|AXButton/,
      );
    }
  },
);
