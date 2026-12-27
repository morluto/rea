import {
  OCI_IMAGE_LAYOUT_BUDGETS,
  ociImageLayoutSchema,
} from "../../src/domain/oci/imageLayout.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, onTestFinished, vi } from "vitest";
import { OCI_IMAGE_LAYOUT_TOOL_CONTRACTS } from "../../src/contracts/oci/ociImageLayoutToolContracts.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import {
  putOciBlob,
  serializeIndex,
  writeOciImageLayoutFixture,
} from "../../src/oci/OciImageLayout.fixture.js";
import { OCI_IMAGE_LAYOUT_LIMITATIONS } from "../../src/oci/OciImageLayoutParser.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { createServer } from "../../src/server/createServer.js";
import { budgetedSummaryOf } from "../fixtures/mcpClientProjection.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { expectInspectionHints } from "../support/mcp/fileInspection.js";
import { mcpTest, type TestMcp } from "../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../support/completeEvidenceByDefault.js";
import { cliTest, createSharedCliRunner } from "../support/cli/cliFixture.js";
import { closedAfterTest } from "../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../support/lifecycleHarness.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";
import { parseEvidence } from "../../src/domain/evidence.js";

const sharedMcp = lazyLocalToolsMcp();

const layoutContract = contractNamed(
  OCI_IMAGE_LAYOUT_TOOL_CONTRACTS,
  "inspect_oci_image_layout",
);
const completeLayoutEvidenceSchema = layoutContract.outputSchema.safeExtend({
  normalized_result: ociImageLayoutSchema,
});

const operation = "inspect_oci_image_layout";
const runCli = createSharedCliRunner(afterAll);

cliTest(
  "matches OCI image layout evidence before and after a layer change across CLI and stdio MCP",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-");
    const { layerDigest } = await writeOciImageLayoutFixture(path, {
      config: {
        author: "image owner",
        history: [{ author: "layer builder", created_by: "add files" }],
      },
    });
    const { call } = await sharedMcp();
    const result = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await call(operation, { path });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    expectCliMcpEvidenceParity(result.json, reply.structuredContent, path);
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
      author: "image owner",
      history: [{ author: "layer builder", created_by: "add files" }],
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
    const updated = await call(operation, { path });
    expect(updated.isError, JSON.stringify(updated.content)).not.toBe(true);
    expectCliMcpEvidenceParity(changed.json, updated.structuredContent, path);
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
  "names the image an attached SBOM describes across CLI and MCP",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-referrer-");
    const written = await writeOciImageLayoutFixture(path);
    const mediaType = "application/vnd.oci.image.manifest.v1+json";
    const image = {
      mediaType,
      digest: written.manifestDigest,
      size: written.manifestSize,
    };
    const sbom = JSON.stringify({
      schemaVersion: 2,
      mediaType,
      artifactType: "application/spdx+json",
      config: {
        mediaType: "application/vnd.oci.empty.v1+json",
        digest: await putOciBlob(path, "{}"),
        size: 2,
      },
      layers: [],
      subject: image,
    });
    const digest = await putOciBlob(path, sbom);
    await writeFile(
      join(path, "index.json"),
      serializeIndex([image, { mediaType, digest, size: sbom.length }]),
    );
    const { call } = await sharedMcp();
    const result = await cli.run({
      arguments: ["inspect-oci-image-layout", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await call(operation, { path });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    expectCliMcpEvidenceParity(result.json, reply.structuredContent, path);
    const { normalized_result: report } = completeLayoutEvidenceSchema.parse(
      result.json,
    );
    expect(report.images).toHaveLength(2);
    expect(report.images.find((row) => row.digest === digest)).toMatchObject({
      architecture: null,
      artifact_type: "application/spdx+json",
      subject: {
        media_type: mediaType,
        digest: image.digest,
        size: image.size,
        present: true,
      },
    });
    expect(report.findings).toEqual([]);
    expect(report.coverage.status).toBe("complete");
  },
);

cliTest(
  "preserves include_env_values through CLI, MCP and retained views",
  async ({ cli }) => {
    const path = await createTestTempDirectory("rea-oci-cli-env-");
    await writeOciImageLayoutFixture(path);
    const { call } = await sharedMcp();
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
const connect = async (mcp: TestMcp) => {
  const session = createTestBinarySession(() => {
    throw new Error(
      "OCI image-layout inspection must not start a deep provider",
    );
  });
  const client = await mcp.connect(createServer({ kind: "session", session }));
  return { client, session };
};

mcpTest(
  "advertises inspect_oci_image_layout and matches CLI limits and recovery",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      await expectInspectionHints(client, "inspect_oci_image_layout");
      const path = await createTestTempDirectory("rea-oci-mcp-");
      await writeOciImageLayoutFixture(path);
      for (const maximum of [1, 2]) {
        const result = await runCli([
          "inspect-oci-image-layout",
          path,
          "--max-entries",
          String(maximum),
          "--json",
        ]);
        expect(result.exitCode).toBe(1);
        const response = await client.callTool({
          name: "inspect_oci_image_layout",
          arguments: { path, max_entries: maximum },
        });
        expect(response.isError).toBe(true);
        const { error } = parseMcpToolError(response);
        expect(error).toMatchObject({
          code: "resource_constraint",
          retryable: false,
          details: {
            operation: "inspect_oci_image_layout",
            limit: {
              control_kind: "parameter",
              parameter: "max_entries",
              effective_value: maximum,
              unit: "count",
              minimum: OCI_IMAGE_LAYOUT_BUDGETS.max_entries.minimum,
              maximum: OCI_IMAGE_LAYOUT_BUDGETS.max_entries.maximum,
              default_value: OCI_IMAGE_LAYOUT_BUDGETS.max_entries.default_value,
              applies_at: "next_call",
            },
            refusal: {
              kind: "adjustable_budget",
              operation: "inspect_oci_image_layout",
              control: "max_entries",
              effective_value: maximum,
              unit: "count",
            },
          },
        });
        expect(error).not.toHaveProperty("details.limit.required_value");
        expect(error).not.toHaveProperty("details.refusal.required_value");
        expect(error).not.toHaveProperty("details.reported_limits.required");
        const bound = error.details?.limit;
        if (!isRecord(bound)) throw new Error("Missing OCI entry limit");
        expect(bound).not.toHaveProperty("cli_flag");
        expect(result.json).toEqual({
          ...error,
          details: {
            ...error.details,
            limit: { ...bound, cli_flag: "--max-entries" },
          },
          remediation: { action: expect.stringContaining("--max-entries") },
        });
      }
      const response = await client.callTool({
        name: "inspect_oci_image_layout",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const recovered = await runCli([
        "inspect-oci-image-layout",
        path,
        "--json",
      ]);
      expect(recovered.exitCode, recovered.stderr).toBe(0);
      expectCliMcpEvidenceParity(
        recovered.json,
        response.structuredContent,
        path,
      );
      const evidence = completeLayoutEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result.artifact.layout_version).toBe("1.0.0");
      expect(evidence.normalized_result.images[0]?.architecture).toBe("amd64");
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "requires an absolute path for inspect_oci_image_layout",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const response = await client.callTool({
        name: "inspect_oci_image_layout",
        arguments: { path: "busybox.oci" },
      });
      expect(response.isError).toBe(true);
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: { operation: "inspect_oci_image_layout" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "refuses a file that is not an OCI image-layout directory",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-oci-mcp-file-");
      const path = join(root, "not-a-layout");
      await writeFile(path, "not a directory");
      const response = await client.callTool({
        name: "inspect_oci_image_layout",
        arguments: { path },
      });
      const result = await runCli(["inspect-oci-image-layout", path, "--json"]);
      expect(result.exitCode).not.toBe(0);
      const { error } = parseMcpToolError(response);
      expectAdapterErrorParity(error, result.json, operation);
      expect(error).toMatchObject({
        details: { operation: "inspect_oci_image_layout" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "returns a bounded summary when omitted detail exceeds the agent result budget and honors detail complete",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "OCI image-layout inspection must not start a deep provider",
      );
    });
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    try {
      const large = await createTestTempDirectory("rea-oci-mcp-large-");
      const labels = Object.fromEntries(
        Array.from({ length: 400 }, (_, index) => [
          `org.example.label.${String(index).padStart(4, "0")}`,
          "x".repeat(120),
        ]),
      );
      await writeOciImageLayoutFixture(large, {
        config: { labels },
      });
      const summarized = await client.callTool({
        name: "inspect_oci_image_layout",
        arguments: { path: large },
      });
      expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
        true,
      );
      const summary = layoutContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary).toMatchObject({
        operation: "inspect_analysis_view",
        normalized_result: {
          kind: "summary",
          parent_operation: "inspect_oci_image_layout",
          summary: {
            artifact: { layout_version: "1.0.0" },
            image_count: 1,
          },
        },
      });
      const { parent_evidence_id: parentId } = summary.normalized_result as {
        readonly parent_evidence_id: string;
      };
      const complete = await client.callTool({
        name: "inspect_oci_image_layout",
        arguments: { path: large, detail: "complete" },
      });
      expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
      const evidence = completeLayoutEvidenceSchema.parse(
        complete.structuredContent,
      );
      expect(evidence.evidence_id).toBe(parentId);
      expect(evidence.normalized_result.images[0]?.labels).toHaveLength(400);
    } finally {
      await session.close();
    }
  },
);

mcpTest.for([1, 515])(
  "stops retained OCI summary publication after cancelling during finding %s",
  async (cancelAt, { mcp }) => {
    const { client, session } = await connect(mcp);
    closedAfterTest(session);
    const path = await createTestTempDirectory("rea-oci-summary-cancel-");
    const layerBytes = Buffer.from("fixture layer");
    const { manifestDigest, manifestSize, layerDigest } =
      await writeOciImageLayoutFixture(path, { layerBytes });
    await writeFile(
      join(path, "index.json"),
      serializeIndex([
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: manifestDigest,
          size: manifestSize,
        },
        ...Array.from({ length: 520 }, (_, index) => ({
          mediaType: `application/vnd.example.note.${index}`,
          digest: layerDigest,
          ...(index === 1 ? {} : { size: layerBytes.length }),
        })),
      ]),
    );
    const inspected = await client.callTool({
      name: operation,
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const parent = completeLayoutEvidenceSchema.parse(
      inspected.structuredContent,
    );
    const findings = parent.normalized_result.findings;
    expect(findings).toHaveLength(521);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    expect(before).toContain(parent.evidence_id);

    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "summary" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel retained OCI summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const isFindings = (rows: readonly unknown[]) =>
      rows.length === findings.length &&
      [0, findings.length - 1].every((index) => {
        const row = rows[index];
        return isRecord(row) && row.message === findings[index]?.message;
      });
    let visited = 0;
    const visit = () => {
      if (++visited !== cancelAt) return;
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const mapRows = Array.prototype.map;
    const map = vi.spyOn(Array.prototype, "map").mockImplementation(function (
      this: unknown[],
      callback,
      receiver,
    ) {
      if (!isFindings(this)) return mapRows.call(this, callback, receiver);
      return mapRows.call(this, (row, index, rows) => {
        visit();
        return callback.call(receiver, row, index, rows);
      });
    });
    const entriesOf = Array.prototype.entries;
    const entries = vi
      .spyOn(Array.prototype, "entries")
      .mockImplementation(function (this: unknown[]) {
        const iterator = entriesOf.call(this);
        if (!isFindings(this)) return iterator;
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visit();
          return step;
        };
        return iterator;
      });
    onTestFinished(() => {
      controller.abort();
      map.mockRestore();
      entries.mockRestore();
      observed.restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "cancel during retained OCI finding scan");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "OCI cancellation",
    );
    observed.restore();
    map.mockRestore();
    entries.mockRestore();
    if (cancelAt === 1) expect.soft(visited).toBeLessThan(findings.length);
    expect.soft(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      summary: {
        index_count: 1,
        image_count: 1,
        finding_count: 521,
        finding_kinds: ["unknown_media_type", "malformed_blob_json"],
      },
    });
  },
);
