import { ociImageLayoutSchema } from "../../src/domain/oci/imageLayout.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { OCI_IMAGE_LAYOUT_TOOL_CONTRACTS } from "../../src/contracts/oci/ociImageLayoutToolContracts.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import {
  writeOciImageLayoutFixture,
  writeOciImageLayoutTarFixture,
} from "../../src/oci/OciImageLayout.fixture.js";
import { OCI_IMAGE_LAYOUT_LIMITATIONS } from "../../src/oci/OciImageLayoutParser.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const layoutContract = contractNamed(
  OCI_IMAGE_LAYOUT_TOOL_CONTRACTS,
  "inspect_oci_image_layout",
);
const completeLayoutEvidenceSchema = layoutContract.outputSchema.safeExtend({
  normalized_result: ociImageLayoutSchema,
});

cliTest(
  "reports OCI image-layout identity and config through the public CLI",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-");
    const { layerDigest } = await writeOciImageLayoutFixture(path);
    const result = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeLayoutEvidenceSchema.parse(result.json);
    expect(evidence).toMatchObject({
      confidence: "observed",
      subject: { identity: { kind: "unknown", reason: "not-observed" } },
    });
    expect(evidence.normalized_result.artifact.layout_version).toBe("1.0.0");
    expect(evidence.normalized_result.images[0]).toMatchObject({
      architecture: "amd64",
      os: "linux",
      user: "nobody",
    });
    expect(evidence.normalized_result.images[0]?.env).toEqual(
      expect.arrayContaining([
        { name: "PATH", value: "/usr/bin" },
        { name: "SECRET", value: "redact-me" },
      ]),
    );
    expect(evidence.normalized_result.limitations).not.toContain(
      OCI_IMAGE_LAYOUT_LIMITATIONS.envRedacted,
    );
    expect(evidence.normalized_result.coverage.status).toBe("complete");

    const layerPath = join(path, "blobs", "sha256", layerDigest.slice(7));
    const layer = await readFile(layerPath);
    layer[0] = layer[0]! ^ 1;
    await writeFile(layerPath, layer);
    const changed = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(changed.exitCode, changed.stderr).toBe(0);
    const changedEvidence = completeLayoutEvidenceSchema.parse(changed.json);
    expect(changedEvidence.subject).toEqual(evidence.subject);
    expect(changedEvidence.evidence_id).not.toBe(evidence.evidence_id);
    expect(changedEvidence.normalized_result.artifact).toEqual(
      evidence.normalized_result.artifact,
    );
    expect(changedEvidence.normalized_result.findings).toContainEqual(
      expect.objectContaining({ kind: "digest_mismatch", digest: layerDigest }),
    );
  },
);

cliTest(
  "matches CLI and MCP observations for the same OCI image layout",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-mcp-");
    await writeOciImageLayoutFixture(path);
    const output = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const report = completeLayoutEvidenceSchema.parse(
      output.json,
    ).normalized_result;
    const { call } = await connectLocalToolsMcp();
    const reply = await call("inspect_oci_image_layout", { path });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    expect(
      completeLayoutEvidenceSchema.parse(reply.structuredContent)
        .normalized_result,
    ).toEqual(report);
  },
);

cliTest("refuses a non-directory through the public CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-oci-cli-invalid-");
  const path = join(root, "not-a-layout");
  await writeFile(path, "not a directory");
  const result = await cli.run({
    arguments: ["inspect-oci-image-layout", path, "--json"],
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.json).toMatchObject({
    details: { operation: "inspect_oci_image_layout" },
  });
});

cliTest(
  "preserves include_env_values through CLI, MCP and retained views",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-env-");
    await writeOciImageLayoutFixture(path);
    const { call } = await connectLocalToolsMcp();
    const output = await cli.run({
      arguments: [
        "inspect-oci-image-layout",
        path,
        "--json",
        "--no-include-env-values",
      ],
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const cliEvidence = completeLayoutEvidenceSchema.parse(output.json);
    expect(cliEvidence.parameters).toEqual({
      path,
      include_env_values: false,
    });
    expect(cliEvidence.normalized_result.images[0]?.env).toEqual(
      expect.arrayContaining([
        { name: "PATH", value: null },
        { name: "SECRET", value: null },
      ]),
    );
    expect(cliEvidence.normalized_result.limitations).toContain(
      OCI_IMAGE_LAYOUT_LIMITATIONS.envRedacted,
    );
    const reply = await call("inspect_oci_image_layout", {
      path,
      include_env_values: false,
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    const evidence = completeLayoutEvidenceSchema.parse(
      reply.structuredContent,
    );
    expect(evidence.normalized_result).toEqual(cliEvidence.normalized_result);
    expect(evidence.subject).toEqual(cliEvidence.subject);
    expect(evidence.subject.identity).toEqual({
      kind: "unknown",
      reason: "not-observed",
    });
    const view = await call("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: evidence.evidence_id,
      },
      view: { kind: "summary" },
    });
    expect(view.isError, JSON.stringify(view)).not.toBe(true);
    const retained = await call("get_evidence_bundle", {
      detail: "complete",
    });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    const bundle = parseEvidenceBundle(
      toolContract("get_evidence_bundle").outputSchema.parse(
        retained.structuredContent,
      ).result,
    );
    expect(
      bundle.records.find(
        (record) => record.evidence_id === evidence.evidence_id,
      ),
    ).toEqual(evidence);
  },
);

cliTest(
  "inspects an OCI image-layout tar archive through the public CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-oci-cli-tar-");
    const path = join(root, "layout.tar");
    const { layerDigest } = await writeOciImageLayoutTarFixture(
      join(root, "layout"),
      path,
    );
    const result = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = completeLayoutEvidenceSchema.parse(result.json);
    expect(evidence.normalized_result.artifact.format).toBe("tar");
    expect(evidence.normalized_result.artifact.layout_version).toBe("1.0.0");
    expect(evidence.normalized_result.findings).toEqual([]);
    expect(evidence.normalized_result.coverage.status).toBe("complete");
    expect(evidence.normalized_result.images[0]?.layers[0]).toMatchObject({
      digest: layerDigest,
      present: true,
    });
    expect(evidence.normalized_result.limitations).toContain(
      OCI_IMAGE_LAYOUT_LIMITATIONS.tarLayout,
    );
  },
);
