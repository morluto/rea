import { holdFirstFileRead } from "../support/holdFirstFileRead.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { resolveSourceToBundleReference } from "../../src/application/javascript/SourceToBundleReference.js";
import { requireAuthenticationHeadroom } from "../../src/application/JsonAuthenticationHeadroom.js";
import * as workflow from "../../src/application/javascript/JavaScriptApplicationWorkflowService.js";
import { historicalSourceGraphStructureSchema } from "../../src/domain/referenceSourceGraph.js";
import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";
import { SOURCE_TO_BUNDLE_COMPARISON_EXAMPLE } from "../../src/contracts/javascript/javascriptApplicationWorkflowExamples.js";
import { createServer } from "../../src/server/createServer.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { ToolResultDelivery } from "../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createMcpSchemaValidation } from "../fixtures/mcpSchemaValidation.js";

vi.mock("../../src/application/JsonAuthenticationHeadroom.js", { spy: true });
vi.mock(
  "../../src/application/javascript/JavaScriptApplicationWorkflowService.js",
  { spy: true },
);
afterEach(() => vi.restoreAllMocks());

it("reports graph headroom before invalid reference data", async () => {
  const root = await createTestTempDirectory("rea-source-headroom-");
  const path = join(root, "graph.json");
  await writeFile(path, "{}");
  const actual = await vi.importActual<
    typeof import("../../src/application/JsonAuthenticationHeadroom.js")
  >("../../src/application/JsonAuthenticationHeadroom.js");
  vi.mocked(requireAuthenticationHeadroom).mockImplementationOnce(
    (value, options) =>
      actual.requireAuthenticationHeadroom(value, {
        ...options,
        availableBytes: 0,
      }),
  );
  const resources = new ArtifactResourceScope();
  try {
    expect(
      await resolveSourceToBundleReference(
        { kind: "file", path },
        undefined,
        resources,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        operation: "compare_source_to_bundle",
        resource: "memory",
        reportedLimits: { input_path: path },
      },
    });
    expect(
      await resolveSourceToBundleReference(
        { kind: "file", path },
        undefined,
        resources,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        operation: "compare_source_to_bundle",
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: expect.arrayContaining(["reference"]),
          }),
        ]),
      },
    });
  } finally {
    await resources.close();
  }
  expect(resources.hasPending).toBe(false);
});

it("reports a graph file whose entries contradict its root commitment as an integrity failure", async () => {
  const root = await createTestTempDirectory("rea-source-tampered-");
  const path = join(root, "graph.json");
  await writeFile(
    path,
    JSON.stringify({
      ...SOURCE_TO_BUNDLE_COMPARISON_EXAMPLE.reference,
      root_sha256: "0".repeat(64),
    }),
  );
  const resources = new ArtifactResourceScope();
  try {
    const resolved = await resolveSourceToBundleReference(
      { kind: "file", path },
      undefined,
      resources,
    );
    if (resolved.ok) throw new Error("Expected a commitment refusal");
    // The entries disagree with their commitment; the request is not at fault,
    // so no input-contract recovery applies.
    const projected = projectAnalysisError(resolved.error);
    expect(projected).toMatchObject({
      code: "evidence_integrity_mismatch",
      category: "integrity_mismatch",
      retryable: false,
    });
    expect(projected).not.toHaveProperty("recovery");
  } finally {
    await resources.close();
  }
});

it("attributes file-I/O cancellation to the comparison and preserves its exact cause", async () => {
  const root = await createTestTempDirectory("rea-reference-io-cancel-");
  const path = join(root, "graph.json");
  await writeFile(
    path,
    JSON.stringify(SOURCE_TO_BUNDLE_COMPARISON_EXAMPLE.reference),
  );
  const held = await holdFirstFileRead(path);
  const controller = new AbortController();
  const cause = new Error("cancel historical graph read");
  const resources = new ArtifactResourceScope();
  try {
    const pending = resolveSourceToBundleReference(
      { kind: "file", path },
      controller.signal,
      resources,
    );
    await held.reached(pending, "first file read");
    controller.abort(cause);
    held.release();
    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "compare_source_to_bundle",
      },
    });
    if (result.ok) throw new Error("Expected cancelled read");
    expect(result.error.cause).toBe(cause);
  } finally {
    held.release();
    await resources.close();
  }
  expect(resources.hasPending).toBe(false);
});

it.each(["validation", "comparison"] as const)(
  "dispatches cancellation during %s before committing session facts",
  async (stage) => {
    const { client, session, path } = await connectedComparison();
    const controller = new AbortController();
    const before = session.exportEvidenceBundle();
    if (stage === "validation") {
      const parse = historicalSourceGraphStructureSchema.safeParse;
      vi.spyOn(
        historicalSourceGraphStructureSchema,
        "safeParse",
      ).mockImplementationOnce((value) => {
        const parsed = parse(value);
        setImmediate(() =>
          controller.abort(new Error("cancel during graph validation")),
        );
        return parsed;
      });
    } else {
      const actual = await vi.importActual<typeof workflow>(
        "../../src/application/javascript/JavaScriptApplicationWorkflowService.js",
      );
      vi.mocked(
        workflow.executeSourceToBundleComparison,
      ).mockImplementationOnce(async (...args) => {
        const compared = await actual.executeSourceToBundleComparison(...args);
        setImmediate(() =>
          controller.abort(new Error("cancel during graph comparison")),
        );
        return compared;
      });
    }
    let settle: (() => void) | undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const errorDelivery = ToolResultDelivery.prototype.toErrorToolResult;
    vi.spyOn(
      ToolResultDelivery.prototype,
      "toErrorToolResult",
    ).mockImplementation(function (
      this: ToolResultDelivery,
      error,
      targetContent,
    ) {
      const result = errorDelivery.call(this, error, targetContent);
      if (
        error instanceof AnalysisCancelledError &&
        error.operation === "compare_source_to_bundle"
      )
        settle?.();
      return result;
    });
    const evidenceDelivery = ToolResultDelivery.prototype.toEvidenceToolResult;
    vi.spyOn(
      ToolResultDelivery.prototype,
      "toEvidenceToolResult",
    ).mockImplementation(function (this: ToolResultDelivery, ...args) {
      const result = evidenceDelivery.apply(this, args);
      if (args[1].name === "compare_source_to_bundle") settle?.();
      return result;
    });
    const pending = client
      .callTool(
        {
          name: "compare_source_to_bundle",
          arguments: {
            ...SOURCE_TO_BUNDLE_COMPARISON_EXAMPLE,
            reference: { kind: "file", path },
            view: { kind: "summary" },
          },
        },
        { signal: controller.signal },
      )
      .then(
        () => null,
        (cause: unknown) => cause,
      );
    expect(await pending).toBeInstanceOf(Error);
    await settled;
    expect(session.exportEvidenceBundle()).toEqual(before);
    await expect(client.ping()).resolves.toEqual({});
  },
);

const connectedComparison = async () => {
  const root = await createTestTempDirectory("rea-source-commit-cancel-");
  const path = join(root, "graph.json");
  await writeFile(
    path,
    JSON.stringify(SOURCE_TO_BUNDLE_COMPARISON_EXAMPLE.reference),
  );
  const session = createTestBinarySession(() => {
    throw new Error("Comparison must not start a native provider");
  });
  const server = createServer({ kind: "session", session });
  const client = new Client(
    { name: "source-cancel", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.close();
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return { client, session, path };
};
