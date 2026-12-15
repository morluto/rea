import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import {
  MANAGED_NATIVE_VERIFICATION_EXAMPLE,
  MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE,
} from "../../../src/contracts/managed/managedWorkflowExamples.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { cliCommandFor } from "../../../src/contracts/cliCommandNames.js";

import { managedEvidenceReferenceCases } from "../../fixtures/managedEvidenceReferences.js";

cliTest(
  "uses an explicitly selected bundle for managed Evidence workflows without rewriting it",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-managed-ref-cli-");
    const bundleName = " selected evidence.json";
    const members = MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members;
    const records = [
      members,
      MANAGED_NATIVE_VERIFICATION_EXAMPLE.managed_boundaries,
      ...MANAGED_NATIVE_VERIFICATION_EXAMPLE.native_observations,
    ];
    const bytes = JSON.stringify(createEvidenceBundle(records));
    await writeFile(join(directory, bundleName), bytes);

    for (const scenario of [
      managedEvidenceReferenceCases.graph,
      managedEvidenceReferenceCases.reconstruction,
      managedEvidenceReferenceCases.verification,
    ]) {
      const command = cliCommandFor(scenario.name);
      const inline = await cli.run({
        arguments: [command, JSON.stringify(scenario.inline), "--json"],
        cwd: directory,
      });
      expect(inline.exitCode, inline.stderr).toBe(0);
      const retained = await cli.run({
        arguments: [
          command,
          JSON.stringify(scenario.retained),
          "--evidence-bundle",
          bundleName,
          "--json",
        ],
        cwd: directory,
      });
      expect(retained.exitCode, retained.stderr).toBe(0);
      expect(parseEvidence(retained.json)).toEqual(parseEvidence(inline.json));
    }

    const missingContext = await cli.run({
      arguments: [
        "project-managed-application-graph",
        JSON.stringify(managedEvidenceReferenceCases.graph.retained),
        "--json",
      ],
      cwd: directory,
    });
    expect(missingContext.exitCode, missingContext.stderr).toBe(1);
    expect(missingContext.json).toMatchObject({
      details: { evidence_id: members.evidence_id, reason: "missing" },
    });
    expect(await readFile(join(directory, bundleName), "utf8")).toBe(bytes);
  },
);

cliTest(
  "refuses a malformed document before reading the selected Evidence bundle",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-evidence-input-cli-");
    for (const command of [
      cliCommandFor("project_managed_application_graph"),
      cliCommandFor("trace_application_feature"),
      cliCommandFor("compare_source_to_bundle"),
      cliCommandFor("reconcile_javascript_runtime"),
      cliCommandFor("compare_wasm_interfaces"),
      cliCommandFor("compare_static_and_observed_endpoints"),
    ]) {
      // The bundle does not exist, so reading it first would fail on it.
      const refused = await cli.run({
        arguments: [
          command,
          "[]",
          "--evidence-bundle",
          "absent.json",
          "--json",
        ],
        cwd: directory,
      });
      expect(refused.exitCode, command).toBe(1);
      expect(refused.json, command).toMatchObject({ code: "invalid_request" });
      expect(JSON.stringify(refused.json), command).not.toContain(
        "absent.json",
      );
    }
  },
);
