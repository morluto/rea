import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { expect, it } from "vitest";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { createEvidence } from "../domain/evidence.js";
import { createEvidenceBundle } from "../domain/evidenceBundle.js";
import { auditEvidenceBundleCommand } from "./EvidenceBundleCommands.js";

const provider = { id: "fixture", name: "Fixture", version: "1" } as const;
const subject = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  format: "file",
} as const;

it("does not print credential-shaped bundle keys from failed audits", async () => {
  const root = await mkdtemp(join(tmpdir(), "rea-audit-failure-"));
  const secretKey = "ghp_" + "a".repeat(36);
  try {
    const bundle = JSON.parse(
      JSON.stringify(
        createEvidenceBundle([
          createEvidence(subject, provider, {
            operation: "observe",
            parameters: {},
            result: { observed: true },
            confidence: "observed",
            authority: "shipped-artifact",
          }),
        ]),
      ),
    ) as { records: [{ normalized_result: Record<string, unknown> }] };
    bundle.records[0]!.normalized_result[secretKey] = "present";
    const path = join(root, "bundle.json");
    await writeFile(path, JSON.stringify(bundle));

    const result = await auditEvidenceBundleCommand(path);

    if (result.ok) throw new Error("Expected the audit command to fail");
    const projection = projectAnalysisError(result.error);
    expect(JSON.stringify(projection)).not.toContain(secretKey);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("attributes audit read cancellation to the audit operation", async () => {
  const result = await auditEvidenceBundleCommand(
    "/tmp/rea-audit-cancellation-bundle.json",
    AbortSignal.abort("fixture cancellation"),
  );

  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected the audit command to fail");
  expect(result.error.message).toContain("audit_evidence_bundle");
  expect(result.error.message).not.toContain("import_evidence_bundle");
});
