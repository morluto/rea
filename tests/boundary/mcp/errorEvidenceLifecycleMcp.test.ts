import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import {
  isCallToolResult,
  isJSONRPCResultResponse,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { phaseArrival, phaseGate } from "../../support/lifecycleHarness.js";
import { z } from "zod";

import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { silentLogger } from "../../../src/logger.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { ErrorEvidenceTransport } from "../../../src/server/ErrorEvidenceTransport.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { withAdmittedAnalysis } from "../../../src/server/analysisAdmission.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createCacheProvider,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fixture = (delivery = createToolResultDelivery(4096)) =>
  createApplicationMcpHarness({
    serverOptions: {
      logger: silentLogger,
      delivery,
      environment: {
        REA_MCP_MAX_INPUT_ELEMENTS: "1024",
      },
    },
  });

const invalidKey = `unexpected_${"x".repeat(6_000)}`;
const invalidRequest = {
  name: "procedure_pseudo_code",
  arguments: { [invalidKey]: true },
};
const retainedReference = (reply: CallToolResult): string => {
  const projected = parseMcpToolError(reply).error;
  expect(projected.code).toBe("resource_constraint");
  return z
    .object({
      evidence_reference: z.object({
        kind: z.literal("retained-evidence"),
        evidence_id: z.string(),
      }),
    })
    .parse(projected.details?.reported_limits).evidence_reference.evidence_id;
};
const readBundle = async (path: string) =>
  parseEvidenceBundle(JSON.parse(await readFile(path, "utf8")));

const authoredRecord = () =>
  createEvidence(
    unknownTarget("not-observed"),
    {
      id: "fixture",
      name: "Authored request publication fixture",
      version: "1",
    },
    { operation: "fixture_publication", parameters: {}, result: true },
  );

const customFixture = (delivery = createToolResultDelivery(4096)) => {
  const session = createTestBinarySession(createCacheProvider([]));
  const server = new EvidenceMcpServer(
    { name: "request-publication-fixture", version: "1" },
    { capabilities: {} },
    (evidence) => session.recordEvidence(evidence),
    delivery,
  );
  const admit = withAdmittedAnalysis({ kind: "session", session });
  return {
    session,
    server,
    admit,
    delivery,
    connect: () =>
      createApplicationMcpHarness({
        session,
        serverOptions: {
          mcpServer: server,
          delivery,
          logger: silentLogger,
          environment: {},
        },
      }),
  };
};

it("publishes an oversized validation-error reference only after an earlier reset finishes", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-error-after-reset-");
  const checkpoint = join(root, "previous.json");
  const exported = join(root, "current.json");
  const previous = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Authored retained observation", version: "1" },
    { operation: "fixture_observation", parameters: {}, result: true },
  );
  expect(test.session.recordEvidence(previous).ok).toBe(true);
  const checkpointCleanup = phaseGate();
  const recoveryQueue = phaseArrival();
  const originalClose = OwnedStagedOutput.prototype.close;
  const originalAdmission = test.session.withAdmittedAnalysis.bind(
    test.session,
  );
  const close = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      await originalClose.call(this);
      if (dirname(this.directory) === root) {
        await checkpointCleanup.hold();
      }
    });
  const admission = vi
    .spyOn(test.session, "withAdmittedAnalysis")
    .mockImplementation((operationName, signal, operation) => {
      const admitted = originalAdmission(operationName, signal, operation);
      if (operationName === invalidRequest.name) recoveryQueue.arrive();
      return admitted;
    });
  const resetting = test.client.callTool({
    name: "reset_investigation",
    arguments: { save_path: checkpoint },
  });
  let invalid: Promise<CallToolResult> | undefined;
  try {
    await checkpointCleanup.reached(resetting, "checkpoint cleanup");
    invalid = test.client.callTool(invalidRequest);
    await recoveryQueue.reached(invalid, "queued error recovery");
    expect(test.session.exportEvidenceBundle().records).toEqual([previous]);
    checkpointCleanup.release();
    const [reset, reply] = await Promise.all([resetting, invalid]);
    expect(reset.isError, JSON.stringify(reset)).not.toBe(true);
    const id = retainedReference(reply);
    const exportReply = await test.client.callTool({
      name: "export_evidence_bundle",
      arguments: { path: exported },
    });
    expect(exportReply.isError, JSON.stringify(exportReply)).not.toBe(true);
    expect((await readBundle(checkpoint)).records).toEqual([previous]);
    const current = await readBundle(exported);
    expect(current.records).toHaveLength(1);
    expect(current.records[0]).toMatchObject({
      evidence_id: id,
      operation: "mcp_tool_error",
      raw_result: { content: [{ text: expect.stringContaining(invalidKey) }] },
    });
  } finally {
    checkpointCleanup.release();
    await Promise.allSettled([
      resetting,
      ...(invalid === undefined ? [] : [invalid]),
    ]);
    admission.mockRestore();
    close.mockRestore();
    await test.close();
  }
});

it("drains retained error publication before checkpointing a later reset", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-error-before-reset-");
  const checkpoint = join(root, "saved.json");
  const errorPublication = phaseGate();
  const resetAdmission = phaseArrival();
  const originalSend = InMemoryTransport.prototype.send;
  const originalReset = test.session.resetInvestigation.bind(test.session);
  let held = false;
  const publication = vi
    .spyOn(InMemoryTransport.prototype, "send")
    .mockImplementation(async function (
      this: InMemoryTransport,
      message,
      options,
    ) {
      if (
        !held &&
        isJSONRPCResultResponse(message) &&
        isCallToolResult(message.result) &&
        message.result.isError === true
      ) {
        held = true;
        await errorPublication.hold();
      }
      await originalSend.call(this, message, options);
    });
  const reset = vi
    .spyOn(test.session, "resetInvestigation")
    .mockImplementation((options) => {
      const resetting = originalReset(options);
      resetAdmission.arrive();
      return resetting;
    });
  const invalid = test.client.callTool(invalidRequest);
  let resetting: Promise<CallToolResult> | undefined;
  try {
    await errorPublication.reached(invalid, "error publication");
    expect(test.session.exportEvidenceBundle().records).toHaveLength(1);
    resetting = test.client.callTool({
      name: "reset_investigation",
      arguments: { save_path: checkpoint },
    });
    await resetAdmission.reached(resetting, "later reset admission");
    errorPublication.release();
    const [reply, cleared] = await Promise.all([invalid, resetting]);
    const id = retainedReference(reply);
    expect(cleared.isError, JSON.stringify(cleared)).not.toBe(true);
    const saved = await readBundle(checkpoint);
    expect(saved.records).toHaveLength(1);
    expect(saved.records[0]).toMatchObject({ evidence_id: id });
    expect(test.session.exportEvidenceBundle().records).toEqual([]);
  } finally {
    errorPublication.release();
    await Promise.allSettled([
      invalid,
      ...(resetting === undefined ? [] : [resetting]),
    ]);
    reset.mockRestore();
    publication.mockRestore();
    await test.close();
  }
});

it.each([
  ["transport overflow", createToolResultDelivery(4096)],
  [
    "agent budget",
    createToolResultDelivery(undefined, {
      REA_AGENT_RESULT_BUDGET_BYTES: "4096",
    }),
  ],
] as const)(
  "does not retain or offer a %s reference after shutdown admission closes",
  async (_, delivery) => {
    const test = closedAfterTest(await fixture(delivery));
    test.session.beginShutdown();
    const reply = await test.client.callTool(invalidRequest);
    const projected = parseMcpToolError(reply).error;
    expect(projected.code).toBe("cancelled");
    expect(projected.details).not.toHaveProperty(
      "reported_limits.evidence_reference",
    );
    expect(projected.details).not.toHaveProperty("failure_delivery");
    expect(test.session.exportEvidenceBundle().records).toEqual([]);
  },
);

it("suppresses a recovered error reply cancelled before its transport write", async () => {
  const test = await fixture();
  const recovery = phaseGate();
  const deliver = ToolResultDelivery.prototype.toErrorToolResult;
  const encoding = vi
    .spyOn(ToolResultDelivery.prototype, "toErrorToolResult")
    .mockImplementation(async function (this: ToolResultDelivery, ...args) {
      const [error] = args;
      if (
        error instanceof AnalysisResourceConstraintError &&
        error.resource === "transport"
      )
        await recovery.hold();
      return deliver.apply(this, args);
    });
  const offered = vi.spyOn(ErrorEvidenceTransport.prototype, "send");
  const wire = vi.spyOn(InMemoryTransport.prototype, "send");
  const controller = new AbortController();
  const pending = test.client
    .callTool(invalidRequest, { signal: controller.signal })
    .catch((cause: unknown) => cause);
  try {
    await recovery.reached(
      pending,
      "encoding the response limit after the SDK offers the validation error",
    );
    const index = offered.mock.calls.findIndex(
      ([message]) =>
        isJSONRPCResultResponse(message) &&
        isCallToolResult(message.result) &&
        message.result.isError === true,
    );
    const offer = offered.mock.calls[index]?.[0];
    const writing = offered.mock.results[index];
    if (offer === undefined || !("id" in offer) || writing?.type !== "return")
      throw new Error("Expected the SDK to offer the validation error reply");
    controller.abort();
    expect(await pending).toBeInstanceOf(Error);
    await expect(test.client.ping()).resolves.toEqual({});
    recovery.release();
    await writing.value;
    expect(
      encoding.mock.calls.filter(
        ([error]) =>
          error instanceof AnalysisResourceConstraintError &&
          error.resource === "transport",
      ),
    ).toHaveLength(1);
    expect(
      wire.mock.calls.some(
        ([message]) =>
          isJSONRPCResultResponse(message) && message.id === offer.id,
      ),
    ).toBe(false);
    expect(test.session.exportEvidenceBundle().records).toHaveLength(1);
    const summary = await test.client.callTool({
      name: "get_evidence_bundle",
      arguments: { detail: "summary" },
    });
    expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
  } finally {
    controller.abort();
    recovery.release();
    await pending;
    wire.mockRestore();
    offered.mockRestore();
    encoding.mockRestore();
    await test.close();
  }
});

it.each(["SDK text", "structured"] as const)(
  "cancels oversized unencoded %s errors before recording overflow Evidence",
  async (representation) => {
    const controller = new AbortController();
    const diagnostic = "Fixture diagnostic. ".repeat(64 * 1024);
    const fixture = customFixture(createToolResultDelivery(768 * 1024));
    const request = { name: "fixture_error_encoding", arguments: {} };
    fixture.server.registerTool(
      request.name,
      { inputSchema: z.strictObject({}) },
      async (): Promise<CallToolResult> =>
        representation === "structured"
          ? { isError: true, content: [], structuredContent: { diagnostic } }
          : { isError: true, content: [{ type: "text", text: diagnostic }] },
    );
    const test = await fixture.connect();
    const send = ErrorEvidenceTransport.prototype.send;
    let cancellation: NodeJS.Immediate | undefined;
    const offered = vi
      .spyOn(ErrorEvidenceTransport.prototype, "send")
      .mockImplementationOnce(function (
        this: ErrorEvidenceTransport,
        message,
        options,
      ) {
        if (
          !isJSONRPCResultResponse(message) ||
          !isCallToolResult(message.result) ||
          message.result.isError !== true
        )
          throw new Error("Expected the SDK to offer the tool error");
        cancellation = setImmediate(() =>
          controller.abort(
            new Error("Cancelled while budgeting the tool error"),
          ),
        );
        return send.call(this, message, options);
      });
    const wire = vi.spyOn(InMemoryTransport.prototype, "send");
    const pending = test.client
      .callTool(request, { signal: controller.signal })
      .catch((cause: unknown) => cause);
    try {
      const outcome = await pending;
      const offer = offered.mock.calls[0]?.[0];
      const writing = offered.mock.results[0];
      if (offer === undefined || !("id" in offer) || writing?.type !== "return")
        throw new Error("Expected the SDK to offer the tool error reply");
      await writing.value;
      expect(test.session.exportEvidenceBundle().records).toHaveLength(0);
      expect(outcome).toMatchObject({ code: "REQUEST_TIMEOUT" });
      expect(
        wire.mock.calls.some(
          ([message]) =>
            isJSONRPCResultResponse(message) && message.id === offer.id,
        ),
      ).toBe(false);
      await expect(test.client.ping()).resolves.toEqual({});
      const retry = await test.client.callTool(request);
      expect(
        test.session
          .exportEvidenceBundle()
          .records.map((record) => record.evidence_id),
      ).toEqual([retainedReference(retry)]);
    } finally {
      if (cancellation !== undefined) clearImmediate(cancellation);
      controller.abort();
      await pending;
      wire.mockRestore();
      offered.mockRestore();
      await test.close();
    }
  },
);

it("cancels queued SDK error recovery before it can write into the next investigation", async () => {
  const test = await fixture();
  const root = await createTestTempDirectory("rea-error-reset-cancellation-");
  const checkpoint = join(root, "saved.json");
  const checkpointCleanup = phaseGate();
  const recoveryQueue = phaseArrival();
  const recoveryCancellation = phaseArrival();
  const originalClose = OwnedStagedOutput.prototype.close;
  const originalAdmission = test.session.withAdmittedAnalysis.bind(
    test.session,
  );
  const close = vi
    .spyOn(OwnedStagedOutput.prototype, "close")
    .mockImplementation(async function (this: OwnedStagedOutput) {
      await originalClose.call(this);
      if (dirname(this.directory) === root) {
        await checkpointCleanup.hold();
      }
    });
  const admission = vi
    .spyOn(test.session, "withAdmittedAnalysis")
    .mockImplementation((operationName, signal, operation) => {
      const admitted = originalAdmission(operationName, signal, operation);
      if (operationName === invalidRequest.name) {
        signal?.addEventListener("abort", () => recoveryCancellation.arrive(), {
          once: true,
        });
        recoveryQueue.arrive();
      }
      return admitted;
    });
  const controller = new AbortController();
  const resetting = test.client.callTool({
    name: "reset_investigation",
    arguments: { save_path: checkpoint },
  });
  let invalid: Promise<unknown> | undefined;
  try {
    await checkpointCleanup.reached(resetting, "checkpoint cleanup");
    invalid = test.client
      .callTool(invalidRequest, { signal: controller.signal })
      .then(
        (reply) => reply,
        (cause: unknown) => cause,
      );
    await recoveryQueue.reached(invalid, "queued cancellable recovery");
    controller.abort(new Error("Caller cancelled queued validation recovery"));
    await recoveryCancellation.reached(
      test.client.ping(),
      "transport cancellation notification",
    );
    expect(await invalid).toMatchObject({
      message: expect.stringContaining(
        "Caller cancelled queued validation recovery",
      ),
    });
    checkpointCleanup.release();
    expect((await resetting).isError).not.toBe(true);
    const current = await test.client.callTool({
      name: "get_evidence_bundle",
      arguments: {},
    });
    expect(current.isError, JSON.stringify(current)).not.toBe(true);
    expect(test.session.exportEvidenceBundle().records).toEqual([]);
    expect((await readBundle(checkpoint)).records).toEqual([]);
  } finally {
    controller.abort();
    checkpointCleanup.release();
    await Promise.allSettled([
      resetting,
      ...(invalid === undefined ? [] : [invalid]),
    ]);
    admission.mockRestore();
    close.mockRestore();
    await test.close();
  }
});

it.each(["handler throws", "output fails validation"] as const)(
  "settles original admission when the SDK reports that %s",
  async (failure) => {
    const fixture = customFixture();
    const record = authoredRecord();
    fixture.server.registerTool(
      "fixture_publication",
      {
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({ accepted: z.literal(true) }),
      },
      async (_input, context) => {
        const admitted = await fixture.admit(
          "fixture_publication",
          context.mcpReq.signal,
          async () => {
            const recorded = fixture.session.recordEvidence(record);
            if (!recorded.ok) throw recorded.error;
            if (failure === "handler throws")
              throw new Error("Fixture handler exception");
            return null;
          },
        );
        if (!admitted.ok)
          return fixture.delivery.toErrorToolResult(admitted.error, false);
        return { content: [], structuredContent: { accepted: false } };
      },
    );
    const test = closedAfterTest(await fixture.connect());
    const root = await createTestTempDirectory("rea-sdk-error-publication-");
    const path = join(root, "saved.json");
    const reply = await test.client
      .callTool({ name: "fixture_publication", arguments: {} })
      .then(
        (result) => result,
        (cause: unknown) => cause,
      );
    if (reply instanceof Error) expect(reply.message.length).toBeGreaterThan(0);
    else expect(reply).toMatchObject({ isError: true });
    const reset = await test.client.callTool({
      name: "reset_investigation",
      arguments: { save_path: path },
    });
    expect(reset.isError, JSON.stringify(reset)).not.toBe(true);
    expect((await readBundle(path)).records).toContainEqual(record);
    expect(test.session.exportEvidenceBundle().records).toEqual([]);
  },
);

it("waits for handler cleanup when cancellation suppresses its unsent SDK reply", async () => {
  const fixture = customFixture();
  const record = authoredRecord();
  const handlerEntry = phaseArrival();
  const handlerCleanup = phaseGate();
  fixture.server.registerTool(
    "fixture_publication",
    { inputSchema: z.strictObject({}) },
    async (_input, context) => {
      const admitted = await fixture.admit(
        "fixture_publication",
        context.mcpReq.signal,
        async () => {
          const recorded = fixture.session.recordEvidence(record);
          if (!recorded.ok) throw recorded.error;
          try {
            const requestId = context.mcpReq.id;
            if (typeof requestId !== "number")
              throw new Error(
                "Expected the fixture client's numeric request ID",
              );
            for (let index = 0; index <= requestId; index += 1)
              await context.mcpReq.send({ method: "ping" });
            handlerEntry.arrive();
            await new Promise<void>((resolve) =>
              context.mcpReq.signal.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
          } finally {
            await handlerCleanup.hold();
          }
          return null;
        },
      );
      return admitted.ok
        ? { content: [{ type: "text", text: "completed fixture cleanup" }] }
        : fixture.delivery.toErrorToolResult(admitted.error, false);
    },
  );
  const test = await fixture.connect();
  const root = await createTestTempDirectory("rea-cancelled-handler-cleanup-");
  const path = join(root, "saved.json");
  const resetAdmission = phaseArrival();
  const originalReset = test.session.resetInvestigation.bind(test.session);
  const reset = vi
    .spyOn(test.session, "resetInvestigation")
    .mockImplementation((options) => {
      const resetting = originalReset(options);
      resetAdmission.arrive();
      return resetting;
    });
  const controller = new AbortController();
  const operation = test.client
    .callTool(
      { name: "fixture_publication", arguments: {} },
      { signal: controller.signal },
    )
    .then(
      (reply) => reply,
      (cause: unknown) => cause,
    );
  let resetting: Promise<CallToolResult> | undefined;
  try {
    await handlerEntry.reached(operation, "fixture handler admission");
    controller.abort(new Error("Cancel before handler cleanup"));
    await handlerCleanup.reached(
      test.client.ping(),
      "cancelled handler cleanup",
    );
    resetting = test.client.callTool({
      name: "reset_investigation",
      arguments: { save_path: path },
    });
    await resetAdmission.reached(resetting, "reset after suppressed reply");
    expect(test.session.exportEvidenceBundle().records).toEqual([record]);
    handlerCleanup.release();
    expect((await resetting).isError).not.toBe(true);
    expect((await readBundle(path)).records).toEqual([record]);
    expect(test.session.exportEvidenceBundle().records).toEqual([]);
  } finally {
    controller.abort();
    handlerCleanup.release();
    await Promise.allSettled([
      operation,
      ...(resetting === undefined ? [] : [resetting]),
    ]);
    reset.mockRestore();
    await test.close();
  }
});
