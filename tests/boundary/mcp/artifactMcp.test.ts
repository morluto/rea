import { javaClassFile } from "../../fixtures/javaClassFile.js";
import {
  fileIdentity,
  fileSubjectDisplay,
} from "../../fixtures/evidenceSubject.js";
import {
  PROCESS_CAPTURE_REFERENCE,
  PROCESS_CAPTURE_RECONSTRUCTION,
  PROCESS_COMPARISON_EVIDENCE,
} from "../../../src/contracts/investigationExamples.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  parseMcpToolError,
  retainedEvidenceDetailsSchema,
} from "../../fixtures/mcpToolError.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { EvidenceIntegrityError } from "../../../src/domain/evidenceErrors.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";

import { artifactInventoryResultSchema } from "../../../src/domain/artifactGraph.js";
import {
  artifactEdgeId,
  artifactGraphDigest,
  artifactManifestId,
  occurrenceIdForLocation,
} from "../../../src/domain/artifactIdentity.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import { parseArtifactInventoryEvidence } from "../../../src/domain/artifactInventoryEvidence.js";
import {
  ok as resultOk,
  err as resultErr,
} from "../../../src/domain/result.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { createPackageWithOptions } from "@electron/asar";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, vi, type MockInstance } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createSingleEntryZip,
  rewriteZipMemberName,
} from "../../fixtures/zipNames.js";

import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { mcpTest as it, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { ownArtifactSession } from "../../support/mcp/artifactSession.js";
import { observeOutcome, phaseGate } from "../../support/lifecycleHarness.js";
import { observeTrackedToolCall } from "../../support/mcpToolCallObserver.js";
import { ArtifactProvider } from "../../../src/artifacts/ArtifactProvider.js";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../../src/contracts/artifactComparisonExample.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { retainedEvidenceUri } from "../../../src/server/retainedEvidenceResource.js";
import { createArtifactBinarySession } from "../../../src/composition/artifactSession.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { DirectoryArtifactReader } from "../../../src/resources/DirectoryArtifactReader.js";
import { observed } from "../../fixtures/analysisExecution.js";
import { cArchiveExecutable } from "../../../src/artifacts/pyinstaller/CArchive.fixture.js";
import { compareUnicodeCodePoints } from "../../../src/domain/unicodeCodePointOrder.js";
import { callOk } from "../../support/mcp/toolResult.js";

const connect = (
  mcp: TestMcp,
  session: Parameters<typeof ownArtifactSession>[0],
  name: string,
): Promise<Client> =>
  mcp.connect(createServer({ kind: "session", session }), {
    name,
    version: "1",
  });

it.for(["retained", "refused"] as const)(
  "preserves a completed file inventory when close fails and Evidence retention is %s",
  async (retention, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-artifact-close-mcp-");
    const path = join(root, "fixture.zip");
    const member = "source.txt";
    await writeFile(path, await createSingleEntryZip(member, "fixture"));
    const session = await createArtifactBinarySession({});
    const inspectionSession = await createArtifactBinarySession({});
    ownArtifactSession(session, onTestFinished);
    ownArtifactSession(inspectionSession, onTestFinished);
    const artifactSession =
      await import("../../../src/composition/artifactSession.js");
    const createPathInspection = artifactSession.createArtifactPathInspection;
    const factory = vi
      .spyOn(artifactSession, "createArtifactPathInspection")
      .mockImplementationOnce((...args) => ({
        ...createPathInspection(...args),
        createArtifactBinarySession: async () => inspectionSession,
      }));
    const resource = "fixture inspection handle";
    const close = vi.spyOn(inspectionSession, "close").mockResolvedValueOnce(
      resultErr(
        new ProviderCleanupError("rea", [resource], {
          reason: "controlled close refusal",
        }),
      ),
    );
    const recordEvidence = session.recordEvidence.bind(session);
    const writer = vi
      .spyOn(session, "recordEvidence")
      .mockImplementation((evidence) =>
        retention === "refused" && evidence.operation === "inventory_artifact"
          ? resultErr(
              new EvidenceIntegrityError(
                "controlled inventory retention refusal",
              ),
            )
          : recordEvidence(evidence),
      );
    try {
      const client = await connect(mcp, session, "artifact-close-retention");
      const result = await client.callTool({
        name: "inspect_artifact",
        arguments: { path, detail: "complete" },
      });
      const { error } = parseMcpToolError(result);
      expect(error).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          resources: [resource],
          diagnostics: {
            cleanup_error: { code: "cleanup_incomplete" },
            partial_observation: {
              result: {
                subject: { root_format: "zip" },
                coverage: { status: "complete-within-substeps" },
              },
            },
          },
        },
      });
      expect(close).toHaveBeenCalledOnce();
      const execution = z
        .object({
          partial_observation: z.object({
            result: z.object({
              substeps: z.array(z.object({ evidence: z.unknown() })),
            }),
            sourceEvidence: z.array(z.unknown()),
          }),
        })
        .parse(error.details?.diagnostics).partial_observation;
      const substepEvidence = execution.result.substeps.map(
        ({ evidence }) => evidence,
      );
      if (retention === "retained") {
        const reference = retainedEvidenceDetailsSchema.parse(
          error.details,
        ).partial_observation;
        expect(substepEvidence).toEqual([reference]);
        expect(execution.sourceEvidence).toEqual([reference]);

        await rm(path);
        const page = await callOk(client, "inspect_analysis_view", {
          source: reference,
          view: {
            kind: "inventory",
            collection: "occurrences",
            logical_paths: [member],
          },
        });
        expect(
          parseEvidence(page.structuredContent).normalized_result,
        ).toMatchObject({
          parent_evidence_id: reference.evidence_id,
          source_complete: true,
          items: [expect.objectContaining({ logical_path: member })],
        });
      } else {
        const inventory = {
          operation: "inventory_artifact",
          normalized_result: {
            occurrences: expect.arrayContaining([
              expect.objectContaining({ logical_path: member }),
            ]),
          },
        };
        expect(error.details).toMatchObject({
          partial_observation: { kind: "inline-evidence", evidence: inventory },
          retention_error: { code: "evidence_integrity_mismatch" },
        });
        expect(substepEvidence).toMatchObject([inventory]);
        expect(execution.sourceEvidence).toMatchObject([inventory]);
      }
      expect(close).toHaveBeenCalledOnce();
      await callOk(client, "close_binary");
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      writer.mockRestore();
      factory.mockRestore();
      close.mockRestore();
      await mcp.close();
    }
  },
);

const directoryCleanupFailure = (reason: string) =>
  new ArtifactReaderFailure("io", reason, {
    cleanup: { reason, resources: ["directory reader"] },
  });

it.for([
  { retention: "retained", cleanupPending: true },
  { retention: "refused", cleanupPending: true },
  { retention: "retained", cleanupPending: false },
] as const)(
  "preserves a completed directory inventory with $retention Evidence and pending cleanup $cleanupPending",
  async ({ retention, cleanupPending }, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-directory-inventory-mcp-");
    const member = join(root, "member.bin");
    await writeFile(member, "fixture");
    const session = await createArtifactBinarySession({});
    ownArtifactSession(session, onTestFinished);
    const close = vi
      .spyOn(DirectoryArtifactReader.prototype, "close")
      .mockRejectedValueOnce(
        directoryCleanupFailure("initial reader close refusal"),
      );
    if (cleanupPending)
      close.mockRejectedValueOnce(
        directoryCleanupFailure("latest reader close refusal"),
      );
    const recordEvidence = session.recordEvidence.bind(session);
    const writer = vi
      .spyOn(session, "recordEvidence")
      .mockImplementation((evidence) =>
        retention === "refused" && evidence.operation === "inventory_artifact"
          ? resultErr(
              new EvidenceIntegrityError(
                "controlled inventory retention refusal",
              ),
            )
          : recordEvidence(evidence),
      );
    try {
      const client = await connect(mcp, session, "directory-inventory-cleanup");
      const result = await client.callTool({
        name: "inspect_artifact",
        arguments: {
          path: root,
          detail: "complete",
          integrity_policy: "record-and-continue",
          artifact_limits: { expanded_bytes: 4096 },
        },
      });
      const { error } = parseMcpToolError(result);
      expect(error).toMatchObject(
        cleanupPending
          ? {
              code: "cleanup_incomplete",
              details: {
                cleanup_reason: "latest reader close refusal",
                resources: ["directory reader"],
              },
            }
          : { code: "artifact_operation_failed" },
      );
      expect(close).toHaveBeenCalledTimes(2);
      expect(close.mock.contexts[0]).toBe(close.mock.contexts[1]);
      await callOk(client, "close_binary");
      expect(close).toHaveBeenCalledTimes(cleanupPending ? 3 : 2);
      if (cleanupPending)
        expect(close.mock.contexts[0]).toBe(close.mock.contexts[2]);

      let inventory: Evidence;
      if (retention === "retained") {
        const reference = retainedEvidenceDetailsSchema.parse(
          error.details,
        ).partial_observation;
        await rm(member);
        const resource = await client.readResource({
          uri: retainedEvidenceUri(reference.evidence_id),
        });
        const [content] = resource.contents;
        if (content === undefined || !("text" in content))
          throw new Error("Expected retained inventory as a text resource");
        inventory = parseEvidence(JSON.parse(content.text));
        expect(inventory.evidence_id).toBe(reference.evidence_id);
      } else {
        const inline = z
          .object({
            partial_observation: z.object({
              kind: z.literal("inline-evidence"),
              evidence: z.unknown(),
            }),
            retention_error: z.object({
              code: z.literal("evidence_integrity_mismatch"),
            }),
          })
          .parse(error.details);
        inventory = parseEvidence(inline.partial_observation.evidence);
      }
      expect(inventory).toMatchObject({
        operation: "inventory_artifact",
        parameters: {
          integrity_policy: "record-and-continue",
          artifact_limits: { expanded_bytes: 4096 },
        },
        normalized_result: {
          effective_limits: { expanded_bytes: 4096 },
          coverage: { status: "complete" },
          occurrences: expect.arrayContaining([
            expect.objectContaining({ logical_path: "member.bin" }),
          ]),
        },
      });
    } finally {
      writer.mockRestore();
      close.mockRestore();
      await mcp.close();
    }
  },
);

it.for(["closed", "recovered", "pending", "incomplete scan"] as const)(
  "retains only completed directory inventory after cancellation with %s",
  async (outcome, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-directory-cancel-mcp-");
    const member = join(root, "member.bin");
    await writeFile(member, "fixture");
    const session = await createArtifactBinarySession({});
    ownArtifactSession(session, onTestFinished);
    const server = createServer({ kind: "session", session });
    const client = await mcp.connect(server, {
      name: "directory-inventory-cancellation",
      version: "1",
    });
    const initialRecords = session.recordsForAnalysis().length;
    const gate = phaseGate();
    const controller = new AbortController();
    const toolCall = observeTrackedToolCall(server, "inspect_artifact");
    const enumeration = DirectoryArtifactReader.prototype.entries;
    let scanSignal: AbortSignal | undefined;
    const entries = vi
      .spyOn(DirectoryArtifactReader.prototype, "entries")
      .mockImplementation(async function* (
        this: DirectoryArtifactReader,
        ...args
      ) {
        scanSignal = args[0];
        if (outcome === "incomplete scan") await gate.hold();
        yield* enumeration.apply(this, args);
      });
    const closeReader = DirectoryArtifactReader.prototype.close;
    const close = vi
      .spyOn(DirectoryArtifactReader.prototype, "close")
      .mockImplementationOnce(async function (this: DirectoryArtifactReader) {
        if (outcome !== "incomplete scan") await gate.hold();
        if (outcome !== "closed")
          throw directoryCleanupFailure("initial reader close refusal");
        await closeReader.call(this);
      });
    const pending = outcome === "pending" || outcome === "incomplete scan";
    if (pending)
      close.mockRejectedValueOnce(
        directoryCleanupFailure("latest reader close refusal"),
      );
    const request = client
      .callTool(
        {
          name: "inspect_artifact",
          arguments: {
            path: root,
            detail: "complete",
            artifact_limits: { expanded_bytes: 4096 },
          },
        },
        { signal: controller.signal },
      )
      .then(
        () => "fulfilled",
        () => "cancelled",
      );
    try {
      await gate.reached(request, "directory inventory cancellation");
      controller.abort();
      await toolCall.cancelled("MCP cancellation delivered");
      expect(scanSignal?.aborted).toBe(true);
      gate.release();
      await expect(request).resolves.toBe("cancelled");
      await toolCall.settled("cancelled directory inventory settled");
      expect(toolCall.replies).toEqual([]);
      expect(close).toHaveBeenCalledTimes(outcome === "closed" ? 1 : 2);
      const recorded = session.recordsForAnalysis().slice(initialRecords);
      await callOk(client, "close_binary");
      expect(close).toHaveBeenCalledTimes(
        pending ? 3 : outcome === "closed" ? 1 : 2,
      );
      expect(
        close.mock.contexts.every((owner) => owner === close.mock.contexts[0]),
      ).toBe(true);
      await expect(client.ping()).resolves.toEqual({});
      if (outcome === "incomplete scan") {
        expect(recorded).toEqual([]);
        return;
      }
      expect(recorded).toHaveLength(1);
      const inventory = recorded[0]!;
      await rm(member);
      const resource = await client.readResource({
        uri: retainedEvidenceUri(inventory.evidence_id),
      });
      const [content] = resource.contents;
      if (content === undefined || !("text" in content))
        throw new Error("Expected retained inventory as a text resource");
      expect(parseEvidence(JSON.parse(content.text))).toMatchObject({
        evidence_id: inventory.evidence_id,
        operation: "inventory_artifact",
        normalized_result: {
          effective_limits: { expanded_bytes: 4096 },
          coverage: { status: "complete" },
          occurrences: expect.arrayContaining([
            expect.objectContaining({ logical_path: "member.bin" }),
          ]),
        },
      });
    } finally {
      controller.abort();
      gate.release();
      await request;
      await toolCall.restore();
      entries.mockRestore();
      close.mockRestore();
      await mcp.close();
    }
  },
);

it("distinguishes a streamed ZIP prefix from the final total on the same open artifact", async ({
  mcp,
  onTestFinished,
}) => {
  const archive = join(
    await createTestTempDirectory("rea-zip-admission-"),
    "sizes.zip",
  );
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const size of [5, 7, 13])
    await writer.add(String(size), new TextReader("x".repeat(size)));
  await writeFile(archive, await writer.close());
  const session = await createArtifactBinarySession({});
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "zip-admission");
  await callOk(client, "open_binary", { path: archive });
  const inspect = (expanded_bytes: number) =>
    client.callTool({
      name: "inspect_artifact",
      arguments: { artifact_limits: { expanded_bytes } },
    });
  const prefix = parseMcpToolError(await inspect(10)).error;
  expect(prefix).toMatchObject({
    code: "resource_constraint",
    details: { reader_limit: { lower_bound: 12, can_increase: true } },
  });
  expect(prefix).not.toHaveProperty("details.reader_limit.required_value");
  expect(prefix.remediation.action).toContain("artifact_limits.expanded_bytes");
  expect(prefix.remediation.action).not.toContain("--artifact-limits");
  expect(prefix.remediation.action).not.toContain(prefix.message);
  expect(prefix.message).toContain("at least 12 bytes");
  const final = parseMcpToolError(await inspect(12)).error;
  expect(final).toHaveProperty("details.reader_limit.required_value", 25);
  expect(final).not.toHaveProperty("details.reader_limit.lower_bound");
  expect(final.remediation.action).not.toContain(final.message);
  expect(final.message).toContain("requires 25 bytes");
  expect((await inspect(25)).isError).not.toBe(true);
});

it("refuses an artifact parent and summary when its actual inventory source cannot be recorded", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory(
    "rea-artifact-source-refusal-mcp-",
  );
  const archive = join(root, "fixture.zip");
  await writeFile(
    archive,
    await createSingleEntryZip("main.js", "console.log('source');\n"),
  );
  const session = await createArtifactBinarySession({});
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-source-refusal");
  const attempted: Evidence[] = [];
  const failure = new EvidenceIntegrityError(
    "controlled inventory source recording refusal",
  );
  const nativeRecord = session.recordEvidence.bind(session);
  let recording: MockInstance<typeof session.recordEvidence> | undefined;
  try {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);
    const before = session.exportEvidenceBundle().records;
    recording = vi
      .spyOn(session, "recordEvidence")
      .mockImplementation((evidence) => {
        attempted.push(evidence);
        return evidence.operation === "inventory_artifact"
          ? resultErr(failure)
          : nativeRecord(evidence);
      });
    const inspected = await client.callTool({
      name: "inspect_artifact",
      arguments: { detail: "summary" },
    });
    expect(inspected.isError).toBe(true);
    expect(parseMcpToolError(inspected)).toMatchObject({
      error: projectAnalysisError(failure),
    });
    expect(attempted.map(({ operation }) => operation)).toEqual([
      "inventory_artifact",
    ]);
    expect(attempted[0]?.normalized_result).toMatchObject({
      occurrences: expect.arrayContaining([
        expect.objectContaining({ logical_path: "main.js" }),
      ]),
    });
    expect(session.exportEvidenceBundle().records).toEqual(before);
  } finally {
    recording?.mockRestore();
    await mcp.close();
  }
});

it.for([
  { unpacked: false, label: "embedded" },
  { unpacked: true, label: "unpacked" },
])(
  "returns actionable local details for an $label ASAR integrity error",
  async ({ unpacked }, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-asar-integrity-mcp-");
    const source = join(root, "source");
    const original = "console.log('ok');\n";
    const changed = "console.log('no');\n";
    await mkdir(source);
    await writeFile(join(source, "main.js"), original);
    const archive = join(root, "fixture.asar");
    await createPackageWithOptions(
      source,
      archive,
      unpacked ? { unpack: "*.js" } : {},
    );
    if (unpacked) {
      await writeFile(join(`${archive}.unpacked`, "main.js"), changed);
    } else {
      const bytes = await readFile(archive);
      const contentOffset = bytes.indexOf(original);
      expect(contentOffset).toBeGreaterThanOrEqual(0);
      bytes.write(changed, contentOffset, "utf8");
      await writeFile(archive, bytes);
    }

    const session = createTestBinarySession(new ArtifactProvider(process.env));
    ownArtifactSession(session, onTestFinished);
    const client = await connect(mcp, session, "asar-integrity-test");
    try {
      const opened = await client.callTool({
        name: "open_binary",
        arguments: { path: archive },
      });
      expect(opened.isError).not.toBe(true);

      const result = await client.callTool({
        name: "inspect_artifact",
        arguments: {},
      });
      expect(result.isError).toBe(true);
      const projected = parseMcpToolError(result);
      expect(projected).toEqual({
        error: {
          code: "artifact_integrity_mismatch",
          category: "integrity_mismatch",
          message: expect.stringMatching(
            /integrity.*inspect_artifact.*integrity_policy=record-and-continue.*untrusted.*fresh copy/iu,
          ),
          details: {
            logical_path: "main.js",
            declared_sha256: createHash("sha256")
              .update(original)
              .digest("hex"),
            calculated_sha256: createHash("sha256")
              .update(changed)
              .digest("hex"),
            unpacked,
            integrity_check: "declared-digest",
            related_parameters: ["integrity_policy"],
          },
          retryable: false,
          retry_class: "never",
          remediation: { action: projected.error.message },
        },
      });
      expect(projected.error.message).not.toContain("--integrity-policy");
      if (unpacked)
        expect(projected.error.message).toMatch(
          /unpacked entry main\.js.*companion file/iu,
        );
    } finally {
      await mcp.close();
    }
  },
);

it("extracts an active archive through MCP when requested", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-artifact-extract-mcp-");
  const archive = join(root, "fixture.zip");
  await writeFile(
    archive,
    await createSingleEntryZip("main.js", "console.log('extract');\n"),
  );

  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-extract-test");
  let outputRoot: string | undefined;
  try {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);

    const result = await client.callTool({
      name: "extract_artifact",
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    const normalized = z
      .object({ output_root: z.string(), artifacts: z.array(z.unknown()) })
      .parse(toolEvidence(result.structuredContent).normalized_result);
    outputRoot = normalized.output_root;
    expect(await readFile(join(outputRoot, "main.js"), "utf8")).toBe(
      "console.log('extract');\n",
    );
    expect(normalized.artifacts).toHaveLength(1);
  } finally {
    try {
      await mcp.close();
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  }
});

it("preserves raw legacy ZIP name bytes and CP437 path interpretation through MCP", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-legacy-zip-name-mcp-");
  const archive = join(root, "legacy-name.zip");
  const rawName = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x2e, 0x74, 0x78, 0x74]);
  await writeFile(
    archive,
    rewriteZipMemberName(
      await createSingleEntryZip("name.txt"),
      "name.txt",
      rawName,
      { utf8Flag: false },
    ),
  );

  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "legacy-zip-name-test");
  try {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);
    const inspected = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    expect(inspected.isError).not.toBe(true);
    const result = toolEvidence(inspected.structuredContent);
    const inspection = z
      .object({ substeps: z.array(z.object({ evidence: z.unknown() })) })
      .parse(result.normalized_result);
    const inventory = z
      .object({ normalized_result: artifactInventoryResultSchema })
      .parse(inspection.substeps[0]?.evidence).normalized_result;
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "╟╤▒█.txt",
        hash_status: "verified",
        limitations: [
          expect.stringMatching(/CP437.*unverified.*c7d1b1db2e747874/iu),
        ],
      }),
    );
  } finally {
    await mcp.close();
  }
});

it("extracts a macOS app bundle through MCP", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-artifact-extract-app-mcp-");
  const contents = join(root, "Fixture.app", "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  const plist =
    '<?xml version="1.0"?><plist><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>';
  await writeFile(join(contents, "Info.plist"), plist);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(0x01000007, 4);
  header.writeUInt32LE(3, 8);
  header.writeUInt32LE(2, 12);
  await writeFile(join(contents, "MacOS", "Fixture"), header);

  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-extract-app-test");
  let outputRoot: string | undefined;
  try {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: join(root, "Fixture.app") },
    });
    expect(opened.isError).not.toBe(true);

    const result = await client.callTool({
      name: "extract_artifact",
      arguments: {},
    });
    expect(result.isError).not.toBe(true);
    const normalized = z
      .object({ output_root: z.string() })
      .parse(toolEvidence(result.structuredContent).normalized_result);
    outputRoot = normalized.output_root;
    expect(
      await readFile(join(outputRoot, "Contents", "Info.plist"), "utf8"),
    ).toBe(plist);
  } finally {
    try {
      await mcp.close();
    } finally {
      if (outputRoot !== undefined)
        await rm(outputRoot, { recursive: true, force: true });
    }
  }
});

it("records an explicitly continued mismatch, preserves verified siblings, and never reports equivalence", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-asar-continue-mcp-");
  const source = join(root, "source");
  await mkdir(source);
  const original = "console.log('ok');\n",
    changed = "console.log('no');\n",
    secondOriginal = "console.log('up');\n",
    secondChanged = "console.log('dn');\n";
  await writeFile(join(source, "main.js"), original);
  await writeFile(join(source, "second.js"), secondOriginal);
  await writeFile(join(source, "sibling.js"), "console.log('sibling');\n");
  const archive = join(root, "fixture.asar");
  await createPackageWithOptions(source, archive, {});
  const bytes = await readFile(archive);
  const contentOffset = bytes.indexOf(original);
  const secondOffset = bytes.indexOf(secondOriginal);
  expect(contentOffset).toBeGreaterThanOrEqual(0);
  expect(secondOffset).toBeGreaterThanOrEqual(0);
  bytes.write(changed, contentOffset, "utf8");
  bytes.write(secondChanged, secondOffset, "utf8");
  await writeFile(archive, bytes);

  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "asar-continue-test");
  try {
    await callOk(client, "open_binary", { path: archive });
    const result = await client.callTool({
      name: "inspect_artifact",
      arguments: {
        integrity_policy: "record-and-continue",
      },
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
      true,
    );
    const compact = toolEvidence(result.structuredContent);
    const evidence = session.evidenceById(compact.evidence_id);
    if (evidence === undefined) throw new Error("missing inventory Evidence");
    const inspection = z
      .object({
        contradictions: z.array(z.unknown()),
        substeps: z.array(
          z.object({
            evidence: z.object({ normalized_result: z.unknown() }),
          }),
        ),
      })
      .parse(compact.normalized_result);
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps[0]?.evidence.normalized_result,
    );
    expect(inspection.contradictions).toHaveLength(2);
    expect(inventory.integrity_contradictions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          logical_path: "main.js",
          trust: "observed-untrusted",
          declared_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
          observed_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        }),
        expect.objectContaining({ logical_path: "second.js" }),
      ]),
    );
    expect(inventory.integrity_contradictions).toHaveLength(2);
    expect(inventory.occurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          logical_path: "main.js",
          hash_status: "mismatched",
        }),
        expect.objectContaining({
          logical_path: "sibling.js",
          hash_status: "verified",
        }),
        expect.objectContaining({
          logical_path: "second.js",
          hash_status: "mismatched",
        }),
      ]),
    );
    const compared = await client.callTool({
      name: "compare_artifacts",
      arguments: {
        left: evidence,
        right: evidence,
      },
    });
    expect(compared.isError).not.toBe(true);
    expect(
      toolEvidence(compared.structuredContent).normalized_result,
    ).toMatchObject({
      status: "contradiction",
      summary: { contradiction: 2 },
      changes: expect.arrayContaining([
        expect.objectContaining({
          logical_path: "main.js",
          classification: "contradiction",
          dimensions: ["integrity"],
        }),
        expect.objectContaining({
          logical_path: "second.js",
          classification: "contradiction",
        }),
      ]),
    });
    const { coverage: _coverage, ...inventoryWithoutCoverage } = inventory;
    const missingCoverage = createEvidence(
      {
        path: archive,
        sha256: inventory.manifest.root_sha256,
        format: "asar",
      },
      compact.provider,
      {
        operation: "inventory_artifact",
        parameters: {},
        result: inventoryWithoutCoverage,
      },
    );
    const retainedComparison = await client.callTool({
      name: "compare_artifacts",
      arguments: { left: evidence, right: missingCoverage },
    });
    expect(retainedComparison.isError, JSON.stringify(retainedComparison)).toBe(
      true,
    );
  } finally {
    await mcp.close();
  }
});

it("rejects inline artifact Evidence whose content does not match its ID", async ({
  mcp,
  onTestFinished,
}) => {
  const session = createTestBinarySession(() => ({
    health: () => Promise.resolve(),
    execute: () => Promise.resolve(observed(null)),
    close: () => Promise.resolve(resultOk(null)),
  }));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-authority-test");
  try {
    const result = await client.callTool({
      name: "compare_artifacts",
      arguments: {
        ...ARTIFACT_COMPARISON_EXAMPLE,
        left: {
          ...ARTIFACT_COMPARISON_EXAMPLE.left,
          limitations: ["caller altered this record"],
        },
      },
    });
    expect(result.isError).toBe(true);
    expect(
      session.evidenceById(ARTIFACT_COMPARISON_EXAMPLE.left.evidence_id),
    ).toBeUndefined();
    expect(
      session.evidenceById(ARTIFACT_COMPARISON_EXAMPLE.right.evidence_id),
    ).toBeUndefined();
  } finally {
    await mcp.close();
  }
});

it("compares inline inventory Evidence without prior session calls", async ({
  mcp,
  onTestFinished,
}) => {
  const session = createTestBinarySession(() => ({
    health: () => Promise.resolve(),
    execute: () => Promise.resolve(observed(null)),
    close: () => Promise.resolve(resultOk(null)),
  }));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-ownership-test");
  try {
    const result = await client.callTool({
      name: "compare_artifacts",
      arguments: ARTIFACT_COMPARISON_EXAMPLE,
    });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
      true,
    );
    expect(
      toolEvidence(result.structuredContent).normalized_result,
    ).toMatchObject({
      status: "changed",
    });
    expect(
      session.evidenceById(ARTIFACT_COMPARISON_EXAMPLE.left.evidence_id),
    ).toBeDefined();
    expect(
      session.evidenceById(ARTIFACT_COMPARISON_EXAMPLE.right.evidence_id),
    ).toBeDefined();
  } finally {
    await mcp.close();
  }
});

it.for(["left", "right"] as const)(
  "stops artifact comparison after cancellation of the completed %s inspection",
  async (side, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory(
      "rea-artifact-comparison-cancel-",
    );
    const paths = { left: join(root, "left"), right: join(root, "right") };
    for (const [name, path] of Object.entries(paths)) {
      await mkdir(path);
      await writeFile(join(path, "source.txt"), name);
    }
    const session = createTestBinarySession(() => {
      throw new Error("Directory comparison must not start a binary provider");
    });
    ownArtifactSession(session, onTestFinished);
    const server = createServer({ kind: "session", session });
    const client = await mcp.connect(server, {
      name: "artifact-comparison-cancel",
      version: "1",
    });
    const artifactSession =
      await import("../../../src/composition/artifactSession.js");
    const createPathInspection = artifactSession.createArtifactPathInspection;
    const gate = phaseGate<AbortSignal | undefined>();
    const inspected: string[] = [];
    let held = false;
    const factory = vi
      .spyOn(artifactSession, "createArtifactPathInspection")
      .mockImplementation((...args) => {
        const dependencies = createPathInspection(...args);
        return {
          ...dependencies,
          async inspectArtifactDirectory(...request) {
            const [path, , options] = request;
            inspected.push(path);
            const inspection = await dependencies.inspectArtifactDirectory(
              ...request,
            );
            if (!held && path === paths[side] && inspection.ok) {
              held = true;
              await gate.hold(options?.signal);
            }
            return inspection;
          },
        };
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toErrorToolResult",
    );
    const controller = new AbortController();
    const request = {
      name: "compare_artifacts",
      arguments: {
        left: { kind: "path", path: paths.left },
        right: { kind: "path", path: paths.right },
      },
    };
    const observed = observeTrackedToolCall(server, request.name);
    const pending = observeOutcome(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      const signal = await gate.reached(
        pending,
        "completed directory inspection",
      );
      expect(signal?.aborted).toBe(false);
      controller.abort(new Error("cancel artifact comparison"));
      await observed.cancelled("comparison cancellation");
      expect(signal?.aborted).toBe(true);
      gate.release();
      await observed.settled("comparison settled");
      expect(await pending).toMatchObject({ ok: false });
      expect(inspected).toEqual(
        side === "left" ? [paths.left] : [paths.left, paths.right],
      );
      expect(observed.replies).toEqual([]);
      const error = delivery.mock.calls.find(
        (_, index) => delivery.mock.contexts[index] === server.delivery,
      )?.[0];
      const sourceSides = side === "left" ? ["left"] : ["left", "right"];
      expect(error).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: request.name,
        argumentObservations: sourceSides.map((argument) => ({
          argument,
          observation: { operation: "inventory_artifact" },
        })),
      });
      expect(session.recordsForAnalysis()).toEqual([]);
      await expect(client.ping()).resolves.toEqual({});
      const retried = await callOk(client, request.name, request.arguments);
      expect(
        parseEvidence(retried.structuredContent).normalized_result,
      ).toMatchObject({
        status: "changed",
      });
    } finally {
      controller.abort();
      gate.release();
      await pending;
      await observed.restore();
      delivery.mockRestore();
      factory.mockRestore();
    }
  },
);

it("returns full artifact graphs inline and compares changed inventories", async ({
  mcp,
  onTestFinished,
}) => {
  const directory = await createTestTempDirectory("rea-artifact-mcp-");
  const archive = join(directory, "fixture.ipa");
  const changedArchive = join(directory, "changed.ipa");
  await writeFile(
    archive,
    await createSingleEntryZip("Payload/Fixture.app/main.js", "main();"),
  );
  await writeFile(
    changedArchive,
    await createSingleEntryZip("Payload/Fixture.app/main.js", "changed();"),
  );
  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-mcp-test");
  try {
    const opened = await client.callTool({
      name: "open_binary",
      arguments: { path: archive },
    });
    expect(opened.isError).not.toBe(true);
    const inspected = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    expect(inspected.isError).not.toBe(true);
    const inspectionResult = toolEvidence(inspected.structuredContent);
    const inspectionEvidence = session.evidenceById(
      inspectionResult.evidence_id,
    );
    if (inspectionEvidence === undefined)
      throw new Error("missing inspection Evidence");
    const inspection = z
      .object({
        substeps: z.array(
          z.object({
            evidence_id: z.string(),
            status: z.literal("completed"),
          }),
        ),
        coverage: z.object({
          status: z.literal("complete-within-substeps"),
          substeps_completed: z.literal(1),
        }),
      })
      .parse(inspectionResult.normalized_result);
    expect(inspection.substeps).toHaveLength(1);
    expect(
      session.evidenceById(inspection.substeps[0]?.evidence_id ?? ""),
    ).toMatchObject({ operation: "inventory_artifact" });
    expect(inspectionEvidence.evidence_links).toEqual([
      inspection.substeps[0]?.evidence_id,
    ]);
    const inventory = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    expect(inventory.isError).not.toBe(true);
    const inventoryResult = toolEvidence(inventory.structuredContent);
    const evidence = session.evidenceById(inventoryResult.evidence_id);
    if (evidence === undefined) throw new Error("missing inventory Evidence");
    expect(evidence).toMatchObject({
      provider: { id: "rea-artifact-graph" },
      subject: { identity: { format: "ipa" } },
    });
    const inventoryInspection = z
      .object({
        substeps: z.array(z.object({ evidence: z.unknown() })),
      })
      .parse(inventoryResult.normalized_result);
    const inventoryEvidence = z
      .object({
        normalized_result: z.object({
          manifest: z.object({ root_format: z.literal("ipa") }),
          occurrences: z.array(z.object({ logical_path: z.string() })),
        }),
      })
      .parse(inventoryInspection.substeps[0]?.evidence);
    expect(inventoryEvidence.normalized_result.occurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          logical_path: "Payload/Fixture.app/main.js",
        }),
      ]),
    );
    const openedChanged = await client.callTool({
      name: "open_binary",
      arguments: { path: changedArchive },
    });
    expect(openedChanged.isError).not.toBe(true);
    const changedInventory = await client.callTool({
      name: "inspect_artifact",
      arguments: {},
    });
    const changedResult = toolEvidence(changedInventory.structuredContent);
    const changedInspection = z
      .object({
        substeps: z.array(z.object({ evidence: z.unknown() })),
      })
      .parse(changedResult.normalized_result);
    const compared = await client.callTool({
      name: "compare_artifacts",
      arguments: {
        left: inventoryInspection.substeps[0]?.evidence,
        right: changedInspection.substeps[0]?.evidence,
      },
    });
    expect(compared.isError).not.toBe(true);
    expect(toolEvidence(compared.structuredContent)).toMatchObject({
      normalized_result: { status: "changed" },
      evidence_id: expect.stringMatching(/^ev_/u),
    });
    const unknowns = await client.callTool({
      name: "list_unknowns",
      arguments: { domain: "artifact-comparison" },
    });
    expect(unknowns.structuredContent).toMatchObject({
      result: {
        items: [
          expect.objectContaining({
            domain: "artifact-comparison",
          }),
        ],
      },
    });
  } finally {
    await mcp.close();
  }
});

it("compares summary Evidence through retained complete inspection parents", async ({
  mcp,
  onTestFinished,
}) => {
  const directory = await createTestTempDirectory("rea-artifact-summary-mcp-");
  const archive = join(directory, "one.zip");
  const changedArchive = join(directory, "two.zip");
  await writeFile(archive, await createSingleEntryZip("a.txt", "same"));
  const changedWriter = new ZipWriter(new Uint8ArrayWriter());
  await changedWriter.add("a.txt", new TextReader("same"));
  await changedWriter.add("b.txt", new TextReader("new"));
  await writeFile(changedArchive, await changedWriter.close());

  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-summary-mcp-test");
  try {
    const summaries = [];
    for (const path of [archive, changedArchive]) {
      const opened = await client.callTool({
        name: "open_binary",
        arguments: { path },
      });
      expect(opened.isError).not.toBe(true);
      const inspected = await client.callTool({
        name: "inspect_artifact",
        arguments: { detail: "summary" },
      });
      expect(inspected.isError).not.toBe(true);
      summaries.push(toolEvidence(inspected.structuredContent));
    }
    const [left, right] = summaries;
    if (left === undefined || right === undefined)
      throw new Error("missing artifact summary Evidence");
    expect(left.operation).toBe("inspect_analysis_view");
    expect(right.operation).toBe("inspect_analysis_view");
    const compared = await client.callTool({
      name: "compare_artifacts",
      arguments: { left, right },
    });
    expect(compared.isError).not.toBe(true);
    const result = toolEvidence(compared.structuredContent);
    expect(result.normalized_result).toMatchObject({ status: "changed" });
    const leftParentId = z
      .object({ parent_evidence_id: z.string() })
      .parse(left.normalized_result).parent_evidence_id;
    const rightParentId = z
      .object({ parent_evidence_id: z.string() })
      .parse(right.normalized_result).parent_evidence_id;
    expect(result.evidence_links).toEqual([leftParentId, rightParentId]);
  } finally {
    await mcp.close();
  }
});

const toolEvidence = (value: unknown) => parseEvidence(value);

const pyInstallerComparisonArchive = (
  typeCode: "m" | "s",
  includeSymlink: boolean,
  includePrefix = false,
) =>
  cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [
      ...(includePrefix
        ? [
            {
              name: "prefix.bin",
              typeCode: "x" as const,
              payload: Buffer.from("prefix bytes"),
              compress: false,
            },
          ]
        : []),
      {
        name: "helper",
        typeCode,
        payload: Buffer.from("same helper bytes"),
        compress: false,
      },
      {
        name: "pyi-contents-directory _internal",
        typeCode: "o",
        payload: Buffer.alloc(0),
        compress: false,
      },
      {
        name: "shared-app:assets/data.bin",
        typeCode: "d",
        payload: Buffer.alloc(0),
        compress: false,
      },
      ...(includeSymlink
        ? [
            {
              name: "unavailable-link",
              typeCode: "n" as const,
              payload: Buffer.from("target"),
              compress: false,
            },
          ]
        : []),
    ],
  });

const inspectArtifactInventoryThroughMcp = async (
  client: Client,
  path: string,
) => {
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path },
  });
  expect(opened.isError).not.toBe(true);
  const reply = await client.callTool({
    name: "inspect_artifact",
    arguments: {},
  });
  expect(reply.isError).not.toBe(true);
  const inspection = artifactInspectionResultSchema.parse(
    toolEvidence(reply.structuredContent).normalized_result,
  );
  const inventory = inspection.substeps.find(
    ({ operation }) => operation === "inventory_artifact",
  )?.evidence;
  if (inventory === undefined) throw new Error("missing inventory Evidence");
  return parseEvidence(inventory);
};

const compareArtifactEvidenceThroughMcp = (
  client: Client,
  left: Record<string, unknown>,
  right: Record<string, unknown>,
) => client.callTool({ name: "compare_artifacts", arguments: { left, right } });

const withForeignMetadataAndNestedZipMember = (
  evidence: ReturnType<typeof parseEvidence>,
) => {
  const inventory = artifactInventoryResultSchema.parse(
    evidence.normalized_result,
  );
  const helper = inventory.occurrences.find(
    ({ logical_path }) => logical_path === "helper",
  );
  if (helper === undefined) throw new Error("missing helper occurrence");
  const { format_metadata: _formatMetadata, ...helperWithoutMetadata } = helper;
  const foreignMetadataId = occurrenceIdForLocation({
    rootArtifactId: inventory.manifest.root_artifact_id,
    logicalPath: "foreign-meta",
    entryKind: "metadata",
  });
  const foreignMetadata = {
    ...helperWithoutMetadata,
    occurrence_id: foreignMetadataId,
    logical_path: "foreign-meta",
    entry_kind: "metadata" as const,
    artifact_format: "zip" as const,
  };
  const nestedZipMember = {
    ...helperWithoutMetadata,
    occurrence_id: occurrenceIdForLocation({
      rootArtifactId: inventory.manifest.root_artifact_id,
      logicalPath: "helper/member.txt",
      entryKind: "file",
    }),
    parent_occurrence_id: helper.occurrence_id,
    logical_path: "helper/member.txt",
    artifact_format: "zip" as const,
  };
  const occurrences = inventory.occurrences
    .concat(foreignMetadata, nestedZipMember)
    .sort((left, right) =>
      compareUnicodeCodePoints(left.logical_path, right.logical_path),
    );
  const edges = inventory.edges
    .map((edge) => {
      const occurrence = occurrences.find(
        ({ occurrence_id }) => occurrence_id === edge.occurrence_id,
      );
      return occurrence === undefined
        ? edge
        : { ...edge, edge_id: artifactEdgeId(edge, occurrence) };
    })
    .sort((left, right) =>
      compareUnicodeCodePoints(left.edge_id, right.edge_id),
    );
  const graphSha256 = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences,
    edges,
    contradictions: inventory.integrity_contradictions,
  });
  const manifestId = artifactManifestId(
    inventory.manifest.root_artifact_id,
    graphSha256,
  );
  const subject = evidence.subject;
  return createEvidence(
    {
      path: fileSubjectDisplay(subject).local_path,
      sha256: fileIdentity(subject).sha256,
      format: fileIdentity(subject).format,
    },
    evidence.provider,
    {
      operation: "inventory_artifact",
      parameters: evidence.parameters,
      confidence: evidence.confidence,
      authority: evidence.authority,
      result: {
        ...inventory,
        occurrences,
        edges,
        manifest: {
          ...inventory.manifest,
          occurrence_count: occurrences.length,
          edge_count: edges.length,
          graph_sha256: graphSha256,
          manifest_id: manifestId,
        },
      },
    },
  );
};

it("does not apply PyInstaller declaration unknowns to foreign metadata or nested ZIP members", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-pyinstaller-scope-mcp-");
  const archive = join(root, "sample");
  await writeFile(archive, pyInstallerComparisonArchive("m", false));
  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "pyinstaller-scope-test");
  try {
    const observed = await inspectArtifactInventoryThroughMcp(client, archive);
    const foreign = withForeignMetadataAndNestedZipMember(observed);
    const response = await compareArtifactEvidenceThroughMcp(
      client,
      foreign,
      foreign,
    );
    expect(response.isError).not.toBe(true);
    expect(
      toolEvidence(response.structuredContent).normalized_result,
    ).toMatchObject({
      status: "unchanged",
      summary: { unknown: 0 },
      changes: [],
    });
  } finally {
    await mcp.close();
  }
});

const verifyComparableDeclarations = async (
  client: Client,
  session: ReturnType<typeof createTestBinarySession>,
  clean: ReturnType<typeof parseEvidence>,
  declarationsPath: string,
  declarationsCopyPath: string,
) => {
  const manifest = artifactInventoryResultSchema.parse(
    clean.normalized_result,
  ).manifest;
  const declarationEvidence = (path: string) =>
    createEvidence(
      { path, sha256: manifest.root_sha256, format: manifest.root_format },
      clean.provider,
      {
        operation: "inventory_artifact",
        parameters: { path },
        result: clean.normalized_result,
        confidence: "observed",
      },
    );
  const original = declarationEvidence(declarationsPath);
  const reconstruction = declarationEvidence(declarationsCopyPath);
  expect(session.recordEvidence(original).ok).toBe(true);
  expect(session.recordEvidence(reconstruction).ok).toBe(true);
  const separateDeclarations = await compareArtifactEvidenceThroughMcp(
    client,
    original,
    reconstruction,
  );
  expect(separateDeclarations.isError).not.toBe(true);
  const comparison = toolEvidence(separateDeclarations.structuredContent);
  expect(comparison.normalized_result).toMatchObject({ status: "unchanged" });
  const verification = await client.callTool({
    name: "verify_reconstruction",
    arguments: {
      specification: {
        name: "Declaration comparison",
        claims: [
          {
            kind: "structural-artifact",
            claim_id: "declarations",
            title: "Declared structure remains equal",
            comparison_evidence_id: comparison.evidence_id,
            dimension: "overall",
          },
        ],
      },
    },
  });
  expect(verification.isError, JSON.stringify(verification)).not.toBe(true);
  expect(
    toolEvidence(verification.structuredContent).normalized_result,
    JSON.stringify(verification),
  ).toMatchObject({
    status: "pass",
  });
};

it("compares PyInstaller declaration facts without inventing payload identity", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-pyinstaller-compare-mcp-");
  const leftPath = join(root, "module");
  const rightPath = join(root, "script");
  const declarationsPath = join(root, "declarations");
  const declarationsCopyPath = join(root, "declarations-copy");
  const modulePath = join(root, "module-clean");
  const shiftedPath = join(root, "module-shifted");
  await Promise.all([
    writeFile(leftPath, pyInstallerComparisonArchive("m", true)),
    writeFile(rightPath, pyInstallerComparisonArchive("s", true)),
    writeFile(declarationsPath, pyInstallerComparisonArchive("s", false)),
    writeFile(declarationsCopyPath, pyInstallerComparisonArchive("s", false)),
    writeFile(modulePath, pyInstallerComparisonArchive("m", false)),
    writeFile(shiftedPath, pyInstallerComparisonArchive("m", false, true)),
  ]);
  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "pyinstaller-compare-test");
  try {
    const left = await inspectArtifactInventoryThroughMcp(client, leftPath);
    const right = await inspectArtifactInventoryThroughMcp(client, rightPath);
    const clean = await inspectArtifactInventoryThroughMcp(
      client,
      declarationsPath,
    );
    const module = await inspectArtifactInventoryThroughMcp(client, modulePath);
    const shifted = await inspectArtifactInventoryThroughMcp(
      client,
      shiftedPath,
    );
    const leftInventory = artifactInventoryResultSchema.parse(
      left.normalized_result,
    );
    const rightInventory = artifactInventoryResultSchema.parse(
      right.normalized_result,
    );
    const leftHelper = leftInventory.occurrences.find(
      ({ logical_path }) => logical_path === "helper",
    );
    const rightHelper = rightInventory.occurrences.find(
      ({ logical_path }) => logical_path === "helper",
    );
    expect(leftHelper?.artifact_id).toBe(rightHelper?.artifact_id);
    expect(leftHelper?.format_metadata).toMatchObject({ type_code: "m" });
    expect(rightHelper?.format_metadata).toMatchObject({ type_code: "s" });
    expect(
      leftInventory.occurrences.filter(
        ({ entry_kind }) => entry_kind === "metadata",
      ),
    ).toHaveLength(2);

    const changed = await compareArtifactEvidenceThroughMcp(
      client,
      left,
      right,
    );
    expect(changed.isError).not.toBe(true);
    const changedResult = toolEvidence(
      changed.structuredContent,
    ).normalized_result;
    expect(changedResult).toMatchObject({
      status: "unknown",
      summary: { changed: 2, unchanged: 2, unknown: 1 },
      changes: expect.arrayContaining([
        expect.objectContaining({
          logical_path: ".",
          classification: "changed",
          dimensions: expect.arrayContaining(["content"]),
        }),
        expect.objectContaining({
          logical_path: "helper",
          classification: "changed",
          dimensions: ["metadata"],
          left_occurrence_id: leftHelper?.occurrence_id,
          right_occurrence_id: rightHelper?.occurrence_id,
        }),
        expect.objectContaining({
          logical_path: "unavailable-link",
          classification: "unknown",
          dimensions: ["availability"],
        }),
      ]),
    });
    const changedPaths = z
      .object({ changes: z.array(z.object({ logical_path: z.string() })) })
      .parse(changedResult)
      .changes.map(({ logical_path }) => logical_path);
    expect(changedPaths).not.toContain("__pyinstaller__/runtime-options/1");
    expect(changedPaths).not.toContain("__pyinstaller__/dependencies/2");

    const declarationsOnly = await client.callTool({
      name: "compare_artifacts",
      arguments: { left: clean, right: clean },
    });
    expect(declarationsOnly.isError).not.toBe(true);
    expect(
      toolEvidence(declarationsOnly.structuredContent).normalized_result,
    ).toMatchObject({
      status: "unchanged",
      summary: { unchanged: 4, unknown: 0 },
      changes: [],
    });

    await verifyComparableDeclarations(
      client,
      session,
      clean,
      declarationsPath,
      declarationsCopyPath,
    );

    const layoutOnly = await client.callTool({
      name: "compare_artifacts",
      arguments: { left: module, right: shifted },
    });
    expect(layoutOnly.isError).not.toBe(true);
    const layoutChanges = z
      .object({ changes: z.array(z.object({ logical_path: z.string() })) })
      .parse(toolEvidence(layoutOnly.structuredContent).normalized_result)
      .changes.map(({ logical_path }) => logical_path);
    expect(layoutChanges).toContain("prefix.bin");
    expect(layoutChanges).not.toContain("helper");

    const unavailableControl = await client.callTool({
      name: "compare_artifacts",
      arguments: { left, right: left },
    });
    expect(unavailableControl.isError).not.toBe(true);
    expect(
      toolEvidence(unavailableControl.structuredContent).normalized_result,
    ).toMatchObject({
      status: "unknown",
      changes: [
        expect.objectContaining({
          logical_path: "unavailable-link",
          classification: "unknown",
        }),
      ],
    });
  } finally {
    await mcp.close();
  }
});

it("discovers artifact target prerequisites and preserves typed MCP refusals", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-artifact-availability-mcp-");
  await writeFile(
    join(root, "sample.zip"),
    await createSingleEntryZip("a.txt", "hello"),
  );
  await writeFile(
    join(root, "plain.plist"),
    "<plist><dict><key>hello</key><string>world</string></dict></plist>",
  );
  await writeFile(
    join(root, "keyed.plist"),
    "<plist><dict><key>$archiver</key><string>NSKeyedArchiver</string><key>$objects</key><array><string>$null</string><string>hello</string></array><key>$top</key><dict><key>root</key><dict><key>CF$UID</key><integer>1</integer></dict></dict></dict></plist>",
  );
  await writeFile(join(root, "Hello.class"), javaClassFile());
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(0x01000007, 4);
  header.writeUInt32LE(3, 8);
  header.writeUInt32LE(2, 12);
  await writeFile(join(root, "standalone"), header);
  await writeFile(join(root, "Tool.app"), header);
  const contents = join(root, "Fixture.app", "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(join(contents, "MacOS", "Fixture"), header);
  await writeFile(
    join(contents, "Info.plist"),
    "<plist><dict><key>CFBundleExecutable</key><string>Fixture</string></dict></plist>",
  );
  const session = createTestBinarySession(
    new ArtifactProvider(process.env, "darwin"),
  );
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-availability-test");
  const operations = [
    "decode_interface_builder",
    "inspect_asset_catalog",
    "inspect_keyed_archive",
    "inspect_jvm_members",
    "trace_dylib_resolution",
  ];
  const availability = async () => {
    const response = await client.callTool({
      name: "binary_session",
      arguments: {},
    });
    const result = toolContract("binary_session").outputSchema.parse(
      response.structuredContent,
    );
    return result.result.tool_availability.groups;
  };
  try {
    const before = await availability();
    for (const name of operations)
      expect(before.find((group) => group.names.includes(name))).toMatchObject({
        available: false,
        reason: "target_required",
      });
    for (const filename of [
      "sample.zip",
      "Hello.class",
      "plain.plist",
      "keyed.plist",
      "standalone",
      "Tool.app",
      "Fixture.app",
    ]) {
      expect(
        (
          await client.callTool({
            name: "open_binary",
            arguments: { path: join(root, filename) },
          })
        ).isError,
      ).not.toBe(true);
      const groups = await availability();
      for (const name of operations) {
        const supported =
          (filename === "Fixture.app" && name !== "inspect_jvm_members") ||
          (filename === "Hello.class" && name === "inspect_jvm_members") ||
          (filename.endsWith(".plist") && name === "inspect_keyed_archive") ||
          (["standalone", "Tool.app"].includes(filename) &&
            name === "trace_dylib_resolution");
        const group = groups.find((entry) => entry.names.includes(name));
        expect(group, `${filename} ${name}`).toMatchObject({
          available: supported,
          reason: supported ? "available" : "target_unsupported",
        });
        if (!supported) {
          expect(group?.remediation).toMatch(/requires an active/);
          const refused = await client.callTool({
            name,
            arguments:
              name === "inspect_jvm_members" ? { table: "methods" } : {},
          });
          expect(parseMcpToolError(refused)).toMatchObject({
            error: { code: "unsupported_target" },
          });
        }
      }
      if (filename.endsWith(".plist")) {
        const inspected = await client.callTool({
          name: "inspect_keyed_archive",
          arguments: {},
        });
        if (filename === "keyed.plist")
          expect(inspected.isError).not.toBe(true);
        else
          expect(parseMcpToolError(inspected)).toMatchObject({
            error: { code: "unsupported_target" },
          });
      }
      await callOk(client, "close_binary");
    }
    await writeFile(
      join(contents, "state.plist"),
      await readFile(join(root, "keyed.plist")),
    );
    for (const format of ["raw-binary", "dos-com"] as const) {
      const opened = await client.callTool({
        name: "open_binary",
        arguments: {
          path: join(root, "Fixture.app"),
          format,
          ...(format === "raw-binary"
            ? { architecture: "x86_64", entry_point: "0x0" }
            : {}),
        },
      });
      expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
      const groups = await availability();
      for (const name of operations.filter(
        (name) => name !== "trace_dylib_resolution",
      ))
        expect(
          groups.find((group) => group.names.includes(name)),
          `${format} ${name}`,
        ).toMatchObject({ available: name !== "inspect_jvm_members" });
      const inspected = await client.callTool({
        name: "inspect_keyed_archive",
        arguments: { path: "Contents/state.plist" },
      });
      expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
      await callOk(client, "close_binary");
    }
  } finally {
    await mcp.close();
  }
});

it("attributes ASAR integrity contradictions to their actual inputs and withholds correlation support", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-asar-attribution-");
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "keep.txt"), "unchanged sibling\n");
  const absentArchive = join(root, "absent.asar");
  await createPackageWithOptions(source, absentArchive, {});
  const original = "console.log('ok');\n";
  const changed = "console.log('no');\n";
  await writeFile(join(source, "main.js"), original);
  const originalArchive = join(root, "original.asar");
  await createPackageWithOptions(source, originalArchive, {});
  const staleBytes = await readFile(originalArchive);
  const offset = staleBytes.indexOf(original);
  expect(offset).toBeGreaterThanOrEqual(0);
  staleBytes.write(changed, offset, "utf8");
  const staleArchive = join(root, "stale.asar");
  await writeFile(staleArchive, staleBytes);
  await writeFile(join(source, "main.js"), changed);
  const currentArchive = join(root, "current.asar");
  await createPackageWithOptions(source, currentArchive, {});
  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-attribution");
  try {
    const observations = [];
    for (const path of [
      originalArchive,
      staleArchive,
      currentArchive,
      absentArchive,
    ]) {
      expect(
        (await client.callTool({ name: "open_binary", arguments: { path } }))
          .isError,
      ).not.toBe(true);
      const inspected = await client.callTool({
        name: "inspect_artifact",
        arguments: { integrity_policy: "record-and-continue" },
      });
      expect(inspected.isError).not.toBe(true);
      observations.push(toolEvidence(inspected.structuredContent));
    }
    for (const record of [
      PROCESS_CAPTURE_REFERENCE,
      PROCESS_CAPTURE_RECONSTRUCTION,
      PROCESS_COMPARISON_EVIDENCE,
    ])
      expect(session.recordEvidence(record).ok).toBe(true);
    const [originalEvidence, stale, current, absent] = observations;
    if (
      originalEvidence === undefined ||
      stale === undefined ||
      current === undefined ||
      absent === undefined
    )
      throw new Error("Expected four artifact observations");
    for (const [left, right, mismatches, presence] of [
      [stale, current, [stale.evidence_id], "changed"],
      [current, stale, [stale.evidence_id], "changed"],
      [stale, stale, [stale.evidence_id], "changed"],
      [originalEvidence, current, [], "changed"],
      [absent, stale, [stale.evidence_id], "added"],
      [stale, absent, [stale.evidence_id], "removed"],
      [absent, current, [], "added"],
      [current, absent, [], "removed"],
    ] as const)
      await assertIntegrityComparison(
        client,
        session,
        left,
        right,
        mismatches,
        presence,
      );
  } finally {
    await mcp.close();
  }
});

const assertIntegrityComparison = async (
  client: Client,
  session: ReturnType<typeof createTestBinarySession>,
  left: ReturnType<typeof toolEvidence>,
  right: ReturnType<typeof toolEvidence>,
  mismatches: readonly string[],
  presence: "added" | "removed" | "changed",
) => {
  const compared = await client.callTool({
    name: "compare_artifacts",
    arguments: { left, right },
  });
  expect(compared.isError).not.toBe(true);
  const comparison = toolEvidence(compared.structuredContent);
  expect(comparison.normalized_result).toMatchObject({
    status: mismatches.length === 0 ? "changed" : "contradiction",
    summary: { contradiction: mismatches.length === 0 ? 0 : 1 },
    integrity_mismatch_evidence_ids: mismatches,
  });
  const unknown = session
    .listUnknowns({ domain: "artifact-comparison" })
    .find((item) => item.question.includes(comparison.evidence_id));
  expect(unknown).toBeDefined();
  const [leftMember, rightMember] = [left, right].map((record) =>
    parseArtifactInventoryEvidence(record).inventory.occurrences.find(
      ({ logical_path }) => logical_path === "main.js",
    ),
  );
  expect(comparison.normalized_result).toMatchObject({
    changes: expect.arrayContaining([
      expect.objectContaining({
        logical_path: "main.js",
        classification: mismatches.length > 0 ? "contradiction" : presence,
        ...(mismatches.length > 0 ? { dimensions: ["integrity"] } : {}),
        left_occurrence_id: leftMember?.occurrence_id ?? null,
        left_artifact_id: leftMember?.artifact_id ?? null,
        right_occurrence_id: rightMember?.occurrence_id ?? null,
        right_artifact_id: rightMember?.artifact_id ?? null,
      }),
    ]),
  });
  if (mismatches.length > 0) {
    expect(unknown?.contradicting_evidence_ids).toEqual(mismatches);
    expect(unknown?.supporting_evidence_ids).toEqual(
      [...new Set([left.evidence_id, right.evidence_id])].filter(
        (id) => !mismatches.includes(id),
      ),
    );
  }
  const correlated = await client.callTool({
    name: "correlate_static_and_runtime",
    arguments: {
      static_comparisons: [comparison],
      runtime_comparisons: [PROCESS_COMPARISON_EVIDENCE],
      mappings: [
        {
          static: {
            comparison_evidence_id: comparison.evidence_id,
            selector: { kind: "artifact", logical_path: "main.js" },
          },
          runtime: {
            comparison_evidence_id: PROCESS_COMPARISON_EVIDENCE.evidence_id,
            dimension: "terminal",
          },
          side_alignment: "left_to_left",
          hypothesis: {
            statement: "Member bytes changed while terminal output did not.",
            expected_pattern: "static_only",
          },
        },
      ],
    },
  });
  expect(correlated.isError).not.toBe(true);
  expect(
    toolEvidence(correlated.structuredContent).normalized_result,
  ).toMatchObject(
    mismatches.length > 0
      ? {
          status: "unknown",
          summary: { hypotheses: 0, unresolved: 1 },
          correlations: {
            items: [
              {
                observed_pattern: "unknown",
                classification: "unresolved_branch",
                static: { status: "contradiction" },
              },
            ],
          },
        }
      : { status: "correlated", summary: { hypotheses: 1, unresolved: 0 } },
  );
};

it("evaluates hypotheses for an unchanged artifact member the comparison omits from its deltas", async ({
  mcp,
  onTestFinished,
}) => {
  const root = await createTestTempDirectory("rea-unchanged-member-mcp-");
  const archives = [];
  for (const [name, value] of [
    ["left", "1"],
    ["right", "9"],
  ] as const) {
    const zip = new ZipWriter(new Uint8ArrayWriter());
    await zip.add("lib/a.js", new TextReader(`var a = ${value};`));
    await zip.add("lib/deep/x.js", new TextReader("unchanged"));
    const archive = join(root, `${name}.zip`);
    await writeFile(archive, await zip.close());
    archives.push(archive);
  }
  const session = createTestBinarySession(new ArtifactProvider(process.env));
  ownArtifactSession(session, onTestFinished);
  const client = await connect(mcp, session, "artifact-unchanged-member");
  try {
    const inventories = [];
    for (const archive of archives) {
      inventories.push(
        await inspectArtifactInventoryThroughMcp(client, archive),
      );
      await callOk(client, "close_binary");
    }
    const [left, right] = inventories;
    if (left === undefined || right === undefined)
      throw new Error("Expected two artifact inventories");
    const compared = await compareArtifactEvidenceThroughMcp(
      client,
      left,
      right,
    );
    expect(compared.isError).not.toBe(true);
    const comparison = toolEvidence(compared.structuredContent);
    expect(comparison.normalized_result).toMatchObject({
      summary: { unchanged: 1 },
    });
    const { changes } = z
      .object({ changes: z.array(z.object({ logical_path: z.string() })) })
      .parse(comparison.normalized_result);
    expect(changes.map(({ logical_path: path }) => path)).not.toContain(
      "lib/deep/x.js",
    );
    for (const record of [
      PROCESS_CAPTURE_REFERENCE,
      PROCESS_CAPTURE_RECONSTRUCTION,
      PROCESS_COMPARISON_EVIDENCE,
    ])
      expect(session.recordEvidence(record).ok).toBe(true);
    const correlate = (logicalPath: string, expectedPattern: string) =>
      client.callTool({
        name: "correlate_static_and_runtime",
        arguments: {
          static_comparisons: [
            {
              kind: "retained-evidence",
              evidence_id: comparison.evidence_id,
            },
          ],
          runtime_comparisons: [
            {
              kind: "retained-evidence",
              evidence_id: PROCESS_COMPARISON_EVIDENCE.evidence_id,
            },
          ],
          mappings: [
            {
              static: {
                comparison_evidence_id: comparison.evidence_id,
                selector: { kind: "artifact", logical_path: logicalPath },
              },
              runtime: {
                comparison_evidence_id: PROCESS_COMPARISON_EVIDENCE.evidence_id,
                dimension: "exit",
              },
              side_alignment: "left_to_left",
              hypothesis: {
                statement: "Compare selected observations.",
                expected_pattern: expectedPattern,
              },
            },
          ],
        },
      });
    for (const [expectedPattern, status, classification] of [
      ["both_unchanged", "correlated", "hypothesis"],
      ["runtime_only", "contradicted", "contradiction"],
    ] as const) {
      const correlated = await correlate("lib/deep/x.js", expectedPattern);
      expect(correlated.isError, JSON.stringify(correlated)).not.toBe(true);
      expect(
        toolEvidence(correlated.structuredContent).normalized_result,
      ).toMatchObject({
        status,
        correlations: {
          items: [
            {
              static: {
                selector: { kind: "artifact", logical_path: "lib/deep/x.js" },
                status: "unchanged",
                conclusion_kind: "derived_relationship",
              },
              runtime: { status: "unchanged" },
              observed_pattern: "both_unchanged",
              classification,
            },
          ],
        },
      });
    }
    const changed = await correlate("lib/a.js", "static_only");
    expect(changed.isError).not.toBe(true);
    expect(
      toolEvidence(changed.structuredContent).normalized_result,
    ).toMatchObject({
      status: "correlated",
      correlations: { items: [{ static: { status: "changed" } }] },
    });
    const absent = await correlate("lib/missing.js", "both_unchanged");
    expect(absent.isError).toBe(true);
    expect(parseMcpToolError(absent).error).toMatchObject({
      code: "invalid_request",
      message:
        "Artifact selector must resolve exactly one compared artifact path",
    });
  } finally {
    await mcp.close();
  }
});
