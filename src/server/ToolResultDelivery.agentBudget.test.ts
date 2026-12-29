import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import * as agentBudgetFailure from "../domain/agentBudgetFailure.js";
import * as jsonSerialization from "../domain/jsonSerialization.js";
import * as jsonValueSizing from "../domain/jsonValueByteLength.js";
import { isRecord } from "../kernel/isRecord.js";
import { createToolResultDelivery } from "./toolResult.js";
import { analysisViewJavaScriptEvidence } from "../../tests/fixtures/analysisView.js";
import { summarizeRetainedAnalysis } from "../application/analysisView/AnalysisViewService.js";

import { parseMcpToolError } from "../../tests/fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { EvidenceLedger } from "../application/investigation/EvidenceLedger.js";
import { createByteEntropyService } from "../composition/binaryDiagnostics/byteEntropy.js";
import { toolContract } from "../contracts/toolContracts.js";
import {
  AGENT_RESULT_BUDGET_ENVIRONMENT,
  PARTIAL_OBSERVATION_DELIVERY,
} from "../domain/agentResultBudget.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  cancelledBy,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import {
  DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
  MINIMUM_AGENT_RESULT_BUDGET_BYTES,
} from "../domain/analysisResourceLimits.js";

const VALID_SEED_BYTES = 16_384;
import { createEvidence, type Evidence } from "../domain/evidence.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { McpToolRequest, runMcpToolRequest } from "./McpToolRequest.js";
import { ToolResultDelivery } from "./ToolResultDelivery.js";
import {
  MCP_RESULT_STRING_LIMIT,
  measureMcpResultWithinBudget,
} from "./toolResultEncoding.js";
import {
  readRetainedEvidenceResource,
  retainedEvidenceLinkCooperatively,
  retainedEvidenceUri,
} from "./retainedEvidenceResource.js";

const contract = toolContract("inspect_byte_entropy");

it("keeps the caller's delivery when the server supplies a default summarizer", () => {
  const delivery = new ToolResultDelivery(65_536);
  for (const supplied of [delivery, new Proxy(delivery, {})]) {
    const configured = supplied.withDefaultEvidenceSummary((value) => ({
      ok: true,
      value,
    }));
    expect(configured).toBe(supplied);
  }
});

const largeEntropyEvidence = async (): Promise<Evidence> => {
  const root = await createTestTempDirectory("rea-delivery-budget-");
  const path = join(root, "bytes");
  await writeFile(path, Buffer.alloc(512 * 1024, "evidence"));
  const inspected = await createByteEntropyService().inspect({
    path,
    block_size: 256,
  });
  if (!inspected.ok) throw inspected.error;
  return inspected.value;
};

it.each([
  [6, "export_evidence_bundle"],
  [7, "inspect_analysis_view"],
] as const)(
  "replaces oversized native result continuations at input limit %i",
  async (inputLimit, operation) => {
    const evidence = await largeEntropyEvidence();
    const ledger = new EvidenceLedger();
    const cursor = (limit: number) => ({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "evidence-json", offset: 0, limit },
        retain_page: false,
      },
    });
    const native = vi.fn(() => ({
      continuation: cursor(512),
      fallback_continuation: cursor(256),
    }));
    const delivery = new ToolResultDelivery(8_192, {
      nativeContinuation: native,
    }).withMaximumInputElements(inputLimit);
    const reply = await delivery.toEvidenceToolResult(
      evidence,
      contract,
      ledger.record(evidence),
    );
    const { error } = parseMcpToolError(reply);
    expect(native).toHaveBeenCalledOnce();
    expect(error.details).toHaveProperty(
      "reported_limits.next_operation",
      operation,
    );
    expect(error.details).not.toHaveProperty(
      "reported_limits.fallback_continuation",
    );
    if (operation === "export_evidence_bundle") {
      expect(error.details).not.toHaveProperty("reported_limits.continuation");
    } else {
      expect(error.details).toHaveProperty(
        "reported_limits.continuation.arguments.view",
        {
          kind: "evidence-json",
          offset: 0,
        },
      );
    }
  },
);

const deliver = (
  delivery: ToolResultDelivery,
  evidence: Evidence,
  ledger: EvidenceLedger,
) => {
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = { detail: undefined, pageable: true };
  return runMcpToolRequest(request, () =>
    delivery.toSummarizableEvidenceToolResult(
      evidence,
      contract,
      ledger.record(evidence),
      undefined,
      (summary) => ledger.record(summary),
    ),
  );
};

const deliveryOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { readonly delivery?: unknown }).delivery;

it.each(["successful", "partial"] as const)(
  "stops sizing %s Evidence before building its summary when cancellation is queued",
  async (kind) => {
    const evidence = await largeEntropyEvidence();
    const ledger = new EvidenceLedger();
    const summarize = vi.fn(() => ({ ok: true as const, value: evidence }));
    const delivery = new ToolResultDelivery(64 * 1024 * 1024, {
      agentBudgetSeed: String(VALID_SEED_BYTES),
      summarizeEvidence: summarize,
    });
    const request = new McpToolRequest(1, contract.name);
    request.deliverySelection = { detail: undefined, pageable: true };
    const failure = new AnalysisInputError(
      contract.name,
    ).retainPartialObservation(evidence);
    const record = ledger.record.bind(ledger);
    const jsonParts = jsonSerialization.jsonParts;
    const started = vi.fn();
    const exhausted = vi.fn();
    const closed = vi.fn();
    const serialize = vi
      .spyOn(jsonSerialization, "jsonParts")
      .mockImplementation(function* (value, pretty) {
        if (
          summarize.mock.calls.length > 0 ||
          value === null ||
          typeof value !== "object" ||
          !("evidence_id" in value) ||
          value.evidence_id !== evidence.evidence_id
        ) {
          yield* jsonParts(value, pretty);
          return;
        }
        started();
        try {
          yield* jsonParts(value, pretty);
          exhausted();
        } finally {
          closed();
        }
      });
    const dispatched = new Promise<void>((resolve) => {
      setImmediate(() => {
        request.cancel(OwnerCancellation.ownerClosed);
        resolve();
      });
    });
    try {
      const result = await runMcpToolRequest(request, () =>
        kind === "successful"
          ? delivery.toSummarizableEvidenceToolResult(
              evidence,
              contract,
              record(evidence),
              undefined,
              record,
            )
          : delivery.toPartialErrorToolResult(failure, false, record),
      );
      await dispatched;

      expect(summarize).not.toHaveBeenCalled();
      expect(started).toHaveBeenCalledOnce();
      expect(exhausted).not.toHaveBeenCalled();
      expect(closed).toHaveBeenCalledOnce();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          details: {
            partial_observation: {
              kind: "retained-evidence",
              evidence_id: evidence.evidence_id,
            },
          },
        },
      });
      expect(ledger.get(evidence.evidence_id)).toEqual(evidence);
      expect(ledger.statistics().evidenceRecords).toBe(1);
    } finally {
      await dispatched;
      serialize.mockRestore();
    }
  },
);

it("stops sizing a partial failure envelope and keeps the recorded Evidence on cancellation", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = { detail: undefined, pageable: true };
  const failure = new AnalysisResourceConstraintError(
    contract.name,
    "capacity",
    "The fixture stopped with diagnostics and partial Evidence.",
    {
      rows: Array.from({ length: 4000 }, (_, offset) => ({
        offset,
        name: `fixture-row-${String(offset)}`,
      })),
    },
    { partialObservation: evidence },
  );
  const delivery = createToolResultDelivery(64 * 1024 * 1024, {
    [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(VALID_SEED_BYTES),
  });
  const isEnvelope = (value: unknown): boolean =>
    isRecord(value) &&
    isRecord(value.details) &&
    value.details.partial_observation === null;
  const measure = vi.spyOn(jsonValueSizing, "jsonValueByteLength");
  const jsonParts = jsonSerialization.jsonParts;
  const started = vi.fn();
  const exhausted = vi.fn();
  const closed = vi.fn();
  const evidenceWalk = vi.fn();
  const serialize = vi
    .spyOn(jsonSerialization, "jsonParts")
    .mockImplementation(function* (value, pretty) {
      if (value !== null && typeof value === "object" && "evidence_id" in value)
        evidenceWalk();
      if (!isEnvelope(value)) {
        yield* jsonParts(value, pretty);
        return;
      }
      started();
      try {
        yield* jsonParts(value, pretty);
        exhausted();
      } finally {
        closed();
      }
    });
  const dispatched = new Promise<void>((resolve) => {
    setImmediate(() => {
      request.cancel(OwnerCancellation.ownerClosed);
      resolve();
    });
  });
  try {
    const result = await runMcpToolRequest(request, () =>
      delivery.toPartialErrorToolResult(failure, false, (value) =>
        ledger.record(value),
      ),
    );
    await dispatched;

    expect(measure.mock.calls.some(([value]) => isEnvelope(value))).toBe(false);
    expect(started).toHaveBeenCalledOnce();
    expect(exhausted).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledOnce();
    expect(evidenceWalk).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([]);
    expect(result.structuredContent).toMatchObject({
      error: {
        details: {
          partial_observation: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
        },
      },
    });
    expect(ledger.get(evidence.evidence_id)).toEqual(evidence);
    expect(ledger.statistics().evidenceRecords).toBe(1);
  } finally {
    await dispatched;
    serialize.mockRestore();
    measure.mockRestore();
  }
});

const frameBytes = (result: unknown): number => {
  const measured = measureMcpResultWithinBudget(
    result,
    Number.MAX_SAFE_INTEGER,
  );
  if (!measured.ok) throw new Error("unbounded measurement failed");
  return measured.bytes;
};

it("only appends a retained example when the entire MCP frame fits", async () => {
  const ledger = new EvidenceLedger();
  const summary = summarizeRetainedAnalysis(analysisViewJavaScriptEvidence(), {
    recordEvidence: (value) => ledger.record(value),
    evidenceById: (id) => ledger.get(id),
  });
  if (!summary.ok) throw summary.error;
  const recorded = ledger.record(summary.value);
  const render = (bytes: number) =>
    new ToolResultDelivery(bytes + 1024).toEvidenceToolResult(
      summary.value,
      toolContract("analyze_javascript_application"),
      recorded,
    );
  const full = await render(65536);
  expect(full.content).toHaveLength(2);
  const bytes = frameBytes(full);
  expect(await render(bytes)).toEqual(full);
  const plain = { ...full, content: full.content.slice(0, 1) };
  expect(await render(bytes - 1)).toEqual(plain);
  expect(await render(frameBytes(plain))).toEqual(plain);
  expect((await render(frameBytes(plain) - 1)).isError).toBe(true);
});

it("counts the delivery facts and the link in the frame check, at the exact boundary", async () => {
  const evidence = await largeEntropyEvidence();
  const unlimited = await deliver(
    createToolResultDelivery(1024 * 1024 * 1024),
    evidence,
    new EvidenceLedger(),
  );
  expect(unlimited.isError).not.toBe(true);
  expect(deliveryOf(unlimited)).toBeDefined();
  expect(unlimited.content.at(-1)?.type).toBe("resource_link");
  const total = frameBytes({
    ...unlimited,
    content: unlimited.content.slice(0, -1),
  });

  const short = await deliver(
    createToolResultDelivery(total - 1 + 1024),
    evidence,
    new EvidenceLedger(),
  );
  expect(short.isError).toBe(true);
  expect(short.structuredContent).toMatchObject({
    error: {
      details: {
        reported_limits: {
          evidence_reference: { evidence_id: evidence.evidence_id },
          agent_budget: { evidence_id: evidence.evidence_id },
        },
        limit: {
          control_kind: "environment",
          environment: "REA_MCP_MAX_RESPONSE_BYTES",
          effective_value: total - 1 + 1024,
          unit: "bytes",
          applies_at: "next_startup",
        },
      },
    },
  });

  const roomy = createToolResultDelivery(total + 1024);
  const sent = await deliver(roomy, evidence, new EvidenceLedger());
  expect(sent.isError).not.toBe(true);
  expect(frameBytes(sent)).toBeLessThanOrEqual(roomy.resultBudgetBytes);
});

it("reads the budget seed from the environment the server captured, not the process", async () => {
  const evidence = await largeEntropyEvidence();
  const previous = process.env[AGENT_RESULT_BUDGET_ENVIRONMENT];
  process.env[AGENT_RESULT_BUDGET_ENVIRONMENT] = String(10 * 1024 * 1024);
  try {
    const defaulted = await deliver(
      createToolResultDelivery(64 * 1024 * 1024),
      evidence,
      new EvidenceLedger(),
    );
    expect(deliveryOf(defaulted)).toMatchObject({
      budget_bytes: DEFAULT_AGENT_RESULT_BUDGET_BYTES,
      budget_source: "default",
    });
    const seeded = await deliver(
      createToolResultDelivery(64 * 1024 * 1024, {
        [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(VALID_SEED_BYTES),
      }),
      evidence,
      new EvidenceLedger(),
    );
    expect(seeded.isError, JSON.stringify(seeded.structuredContent)).not.toBe(
      true,
    );
    expect(deliveryOf(seeded)).toMatchObject({
      budget_bytes: VALID_SEED_BYTES,
      budget_source: "setting",
    });
    const invalid = await deliver(
      createToolResultDelivery(64 * 1024 * 1024, {
        [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(
          MAXIMUM_AGENT_RESULT_BUDGET_BYTES + 1,
        ),
      }),
      evidence,
      new EvidenceLedger(),
    );
    expect(deliveryOf(invalid)).toBeUndefined();
    expect((invalid.structuredContent as Evidence).operation).toBe(
      "inspect_byte_entropy",
    );
  } finally {
    if (previous === undefined)
      delete process.env[AGENT_RESULT_BUDGET_ENVIRONMENT];
    else process.env[AGENT_RESULT_BUDGET_ENVIRONMENT] = previous;
  }
});

it("retains an inline over-budget partial observation with the request's writer, and keeps it inline without one", async () => {
  const evidence = await largeEntropyEvidence();
  const failure = () =>
    new AnalysisResourceConstraintError(
      contract.name,
      "capacity",
      "The fixture stopped after completing its observation.",
      null,
      { partialObservation: evidence },
    );
  const errorOf = (result: { readonly content: readonly unknown[] }) =>
    (
      JSON.parse((result.content[0] as { text: string }).text) as {
        readonly error: { readonly details: Record<string, unknown> };
      }
    ).error;
  const deliverFailure = (
    record:
      | ((value: Evidence) => ReturnType<EvidenceLedger["record"]>)
      | undefined,
    seed?: string,
  ) => {
    const request = new McpToolRequest(1, contract.name);
    request.deliverySelection = { detail: undefined, pageable: true, record };
    return runMcpToolRequest(request, () =>
      createToolResultDelivery(64 * 1024 * 1024, {
        [AGENT_RESULT_BUDGET_ENVIRONMENT]: seed,
      }).toErrorToolResult(failure(), false),
    );
  };

  const ledger = new EvidenceLedger();
  const budgeted = errorOf(
    await deliverFailure((value) => ledger.record(value)),
  );
  expect(budgeted.details.partial_observation).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: { parent_evidence_id: evidence.evidence_id },
  });
  expect(budgeted.details[PARTIAL_OBSERVATION_DELIVERY]).toMatchObject({
    evidence_id: evidence.evidence_id,
    retained: "session",
  });
  expect(ledger.forAnalysis(evidence.evidence_id)).toEqual(evidence);

  const partialBytes = Buffer.byteLength(JSON.stringify(evidence));
  const roomy = errorOf(
    await deliverFailure(
      (value) => new EvidenceLedger().record(value),
      String(partialBytes + 4096),
    ),
  );
  expect(roomy.details).not.toHaveProperty(PARTIAL_OBSERVATION_DELIVERY);
  expect(roomy.details.partial_observation).toEqual(
    JSON.parse(JSON.stringify(evidence)),
  );

  const inline = errorOf(await deliverFailure(undefined));
  expect(inline.details.partial_observation).toEqual(
    JSON.parse(JSON.stringify(evidence)),
  );
  expect(inline.details).not.toHaveProperty(PARTIAL_OBSERVATION_DELIVERY);
});

it("links the complete record only when one read can fit the frame, and refuses a larger read with the cursor", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  const uri = new URL(retainedEvidenceUri(evidence.evidence_id));
  const completeBytes = Buffer.byteLength(JSON.stringify(evidence));
  const linked = await deliver(
    createToolResultDelivery(64 * 1024 * 1024),
    evidence,
    ledger,
  );
  expect(linked.content.at(-1)).toMatchObject({
    type: "resource_link",
    uri: uri.href,
    size: completeBytes,
  });
  const lookup = (id: string) => ledger.forAnalysis(id);
  const serialize = vi.spyOn(jsonSerialization, "jsonParts");
  try {
    const read = await readRetainedEvidenceResource(
      uri,
      evidence.evidence_id,
      { lookup, budgetBytes: 64 * 1024 * 1024 },
      new AbortController().signal,
    );
    expect((read.contents[0] as { text: string }).text).toBe(
      JSON.stringify(evidence),
    );
    expect(serialize).toHaveBeenCalledExactlyOnceWith(evidence);
  } finally {
    serialize.mockRestore();
  }

  const escaped = createToolResultDelivery(completeBytes + 1024 + 2048);
  expect(escaped.resultBudgetBytes).toBeGreaterThanOrEqual(completeBytes);
  const escapedResult = await deliver(escaped, evidence, new EvidenceLedger());
  expect(escapedResult.isError).not.toBe(true);
  expect(escapedResult.content.map(({ type }) => type)).toEqual(["text"]);

  const narrow = createToolResultDelivery(completeBytes);
  const unlinked = await deliver(narrow, evidence, new EvidenceLedger());
  expect(unlinked.isError).not.toBe(true);
  expect(unlinked.content.map(({ type }) => type)).toEqual(["text"]);
  await expect(
    readRetainedEvidenceResource(
      uri,
      evidence.evidence_id,
      { lookup, budgetBytes: narrow.resultBudgetBytes },
      new AbortController().signal,
    ),
  ).rejects.toThrow(
    expect.objectContaining({
      code: -32600,
      data: expect.objectContaining({
        reason: "response-budget",
        next: {
          operation: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: evidence.evidence_id,
            },
            view: { kind: "evidence-json", offset: 0 },
            retain_page: false,
          },
        },
      }),
    }),
  );
});

it.each([
  { outcome: "a successful read", budgetBytes: 64 * 1024 },
  { outcome: "a budget refusal", budgetBytes: 2048 },
])(
  "honors cancellation queued before delivering $outcome",
  async ({ budgetBytes }) => {
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: contract.name,
        parameters: {},
        result: { text: "reading ".repeat(1024) },
      },
    );
    const ledger = new EvidenceLedger();
    expect(ledger.record(evidence).ok).toBe(true);
    const lookup = (id: string) => ledger.forAnalysis(id);
    const retained = lookup(evidence.evidence_id);
    if (retained === undefined)
      throw new Error("The fixture was not retained.");
    const uri = new URL(retainedEvidenceUri(evidence.evidence_id));
    const controller = new AbortController();
    const reason = new Error("cancelled before resource delivery");
    const jsonParts = jsonSerialization.jsonParts;
    let cancellation: ReturnType<typeof setImmediate> | undefined;
    const serialize = vi
      .spyOn(jsonSerialization, "jsonParts")
      .mockImplementation(function* (value, pretty) {
        if (value !== retained) {
          yield* jsonParts(value, pretty);
          return;
        }
        try {
          yield* jsonParts(value, pretty);
        } finally {
          cancellation = setImmediate(() => controller.abort(reason));
        }
      });
    try {
      await expect(
        readRetainedEvidenceResource(
          uri,
          evidence.evidence_id,
          { lookup, budgetBytes },
          controller.signal,
        ),
      ).rejects.toBe(reason);
    } finally {
      if (cancellation !== undefined) clearImmediate(cancellation);
      serialize.mockRestore();
    }
    await expect(
      readRetainedEvidenceResource(
        uri,
        evidence.evidence_id,
        { lookup, budgetBytes: 64 * 1024 },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      contents: [{ text: JSON.stringify(retained) }],
    });
  },
);

it("charges escaped fragments identically for retained links and reads", async () => {
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: contract.name,
      parameters: {},
      result: {
        text: "é😀".repeat(8192),
        escaped: '"\\\n\t\u0000'.repeat(2048),
      },
    },
    { immutable: true },
  );
  const encoded = JSON.stringify(JSON.stringify(evidence));
  const bytes = 1024 + Buffer.byteLength(encoded) - 2;
  const units = 1024 + encoded.length - 2;
  const size = Buffer.byteLength(JSON.stringify(evidence));
  await expect(
    retainedEvidenceLinkCooperatively(evidence, size, bytes),
  ).resolves.toMatchObject({
    size,
    uri: retainedEvidenceUri(evidence.evidence_id),
  });
  await expect(
    retainedEvidenceLinkCooperatively(evidence, size, bytes - 1),
  ).resolves.toBeUndefined();
  const uri = new URL(retainedEvidenceUri(evidence.evidence_id));
  const read = (budgetBytes: number, stringLimit: number, record = evidence) =>
    readRetainedEvidenceResource(
      uri,
      evidence.evidence_id,
      { lookup: () => record, budgetBytes, stringLimit },
      new AbortController().signal,
    );
  await expect(read(bytes, units)).resolves.toMatchObject({
    contents: [{ text: JSON.stringify(evidence) }],
  });
  await expect(read(bytes - 1, units)).rejects.toMatchObject({
    data: { constraint: "receive-buffer" },
  });
  await expect(read(bytes, units - 1)).rejects.toMatchObject({
    data: { constraint: "string-length" },
  });
  const limitations = [...evidence.limitations];
  const mutable = { ...evidence, limitations };
  await expect(read(bytes, units, mutable)).resolves.toMatchObject({
    contents: [{ text: JSON.stringify(evidence) }],
  });
  limitations.push("more");
  await expect(read(bytes, units + 100, mutable)).rejects.toMatchObject({
    data: { constraint: "receive-buffer" },
  });
});

it("names the bound a refused retained read crossed: REA's string limit before the byte budget", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  expect(ledger.record(evidence).ok).toBe(true);
  const lookup = (id: string) => ledger.forAnalysis(id);
  const uri = new URL(retainedEvidenceUri(evidence.evidence_id));
  const completeBytes = Buffer.byteLength(JSON.stringify(evidence));
  const refusal = async (budgetBytes: number, stringLimit?: number) => {
    try {
      await readRetainedEvidenceResource(
        uri,
        evidence.evidence_id,
        { lookup, budgetBytes, stringLimit },
        new AbortController().signal,
      );
    } catch (error: unknown) {
      return error as { message: string; data: Record<string, unknown> };
    }
    throw new Error("The read was not refused");
  };
  const next = {
    operation: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: evidence.evidence_id },
      view: { kind: "evidence-json", offset: 0 },
    },
  };
  const paging =
    "Page its exact JSON with next, an inspect_analysis_view evidence-json cursor, following coverage.next_offset.";

  const narrow = await refusal(completeBytes);
  expect(narrow.data).toMatchObject({
    constraint: "receive-buffer",
    result_budget_bytes: completeBytes,
    next,
  });
  expect(narrow.message).toBe(
    `Evidence ${evidence.evidence_id} is larger than one MCP response on this connection (${String(completeBytes)} bytes). ${paging}`,
  );

  const roomy = 64 * 1024 * 1024;
  const long = await refusal(roomy, completeBytes);
  expect(long.data).toEqual({
    uri: uri.href,
    reason: "response-budget",
    constraint: "string-length",
    result_budget_bytes: roomy,
    next: narrow.data.next,
  });
  expect(long.message).toContain(
    `REA's reserved single-string limit is ${String(completeBytes)} UTF-16 code units`,
  );
  expect(long.message).toContain("REA_MCP_MAX_RESPONSE_BYTES does not raise");
  expect(long.message).not.toContain(`${String(roomy)} bytes`);
  expect(long.message).toContain(paging);

  const both = await refusal(2048, 2048);
  expect(both.data).toMatchObject({ constraint: "string-length" });
  expect(both.message).toContain(
    "REA's reserved single-string limit is 2048 UTF-16 code units",
  );
});

it("summarizes a failure with an oversized observation and still links its partial", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  const delivery = createToolResultDelivery(1024 * 1024);
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = {
    detail: undefined,
    pageable: true,
    record: (value) => ledger.record(value),
  };
  const result = await runMcpToolRequest(request, () =>
    delivery.toErrorToolResult(
      new AnalysisResourceConstraintError(
        contract.name,
        "capacity",
        "The fixture stopped after completing its observation.",
        null,
        { partialObservation: evidence },
      ),
      false,
      {
        completed_observation: {
          kind: "unretained-evidence",
          evidence: { filler: "x".repeat(2 * 1024 * 1024) },
        },
      },
    ),
  );
  expect(result.content.map(({ type }) => type)).toEqual([
    "text",
    "resource_link",
  ]);
  expect(result.content[1]).toMatchObject({
    uri: `rea://evidence/${evidence.evidence_id}`,
  });
  const [text] = result.content;
  expect(
    Buffer.byteLength((text as { text: string }).text),
  ).toBeLessThanOrEqual(DEFAULT_AGENT_RESULT_BUDGET_BYTES);
  const { structuredContent: _carrier, ...wire } = result;
  expect(
    measureMcpResultWithinBudget(wire, delivery.resultBudgetBytes).ok,
  ).toBe(true);
});

it("bounds delivery when the complete record fits the ledger but its summary does not", async () => {
  const evidence = await largeEntropyEvidence();
  const measuring = new EvidenceLedger();
  expect(measuring.record(evidence).ok).toBe(true);
  const ledger = new EvidenceLedger({
    maximumRepresentationBytes:
      measuring.statistics().retainedRepresentationBytes,
  });
  const result = await deliver(
    createToolResultDelivery(64 * 1024 * 1024),
    evidence,
    ledger,
  );
  expect(result.isError).toBe(true);
  expect(frameBytes(result)).toBeLessThanOrEqual(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  );
  expect(result.structuredContent).toMatchObject({
    error: {
      code: "resource_constraint",
      details: {
        reported_limits: {
          agent_budget: {
            retained: "session",
            note: expect.stringContaining("its summary could not be retained"),
            evidence_id: evidence.evidence_id,
            next: {
              operation: "inspect_analysis_view",
              arguments: {
                source: {
                  kind: "retained-evidence",
                  evidence_id: evidence.evidence_id,
                },
                view: { kind: "evidence-json", offset: 0 },
              },
            },
          },
        },
        limit: {
          setting: "delivery.agent_result_budget_bytes",
          effective_value: DEFAULT_AGENT_RESULT_BUDGET_BYTES,
          unit: "bytes",
          minimum: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
          maximum: MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
          source: "default",
          applies_at: "next_operation",
          agent_editable: true,
          scope: "rea-runtime",
          update_mode: "runtime",
          pending_restart: false,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: contract.name,
          control: "delivery.agent_result_budget_bytes",
          setting: "delivery.agent_result_budget_bytes",
          effective_value: DEFAULT_AGENT_RESULT_BUDGET_BYTES,
          unit: "bytes",
          range: {
            minimum: MINIMUM_AGENT_RESULT_BUDGET_BYTES,
            maximum: MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
          },
          source: "default",
        },
      },
    },
  });
  expect(ledger.statistics().evidenceRecords).toBe(1);
});

it("keeps complete delivery when the contract rejects the summary", async () => {
  const evidence = await largeEntropyEvidence();
  const completeOnly = {
    ...contract,
    outputSchema: z.custom<Evidence>(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        (value as { evidence_id?: unknown }).evidence_id ===
          evidence.evidence_id,
    ),
  } as unknown as typeof contract;
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = { detail: undefined, pageable: true };
  const ledger = new EvidenceLedger();
  const result = await runMcpToolRequest(request, () =>
    createToolResultDelivery(64 * 1024 * 1024).toSummarizableEvidenceToolResult(
      evidence,
      completeOnly,
      ledger.record(evidence),
      undefined,
      (summary) => ledger.record(summary),
    ),
  );
  expect(result.isError).not.toBe(true);
  expect(deliveryOf(result)).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    evidence_id: evidence.evidence_id,
  });
  expect(ledger.statistics().evidenceRecords).toBe(1);
});

it("tells the caller not to repeat a retained call that had effects", async () => {
  const evidence = await largeEntropyEvidence();
  const remediation = async (budgeted: typeof contract): Promise<string> => {
    const ledger = new EvidenceLedger();
    const result = await createToolResultDelivery(
      64 * 1024,
    ).toEvidenceToolResult(evidence, budgeted, ledger.record(evidence));
    expect(result.isError).toBe(true);
    return (
      result.structuredContent as {
        readonly error: { readonly remediation: { readonly action: string } };
      }
    ).error.remediation.action;
  };
  const effectful = {
    ...contract,
    effects: { ...contract.effects, idempotent: false },
  } as typeof contract;
  expect(await remediation(effectful)).toContain(
    "Do not repeat the completed call",
  );
  expect(await remediation(contract)).not.toContain(
    "Do not repeat the completed call",
  );
});

it.each(["resource_constraint", "cancelled"] as const)(
  "does not retain a second failure when the ledger refuses over-budget evidence (%s)",
  async (code) => {
    const evidence = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      {
        operation: contract.name,
        parameters: {},
        result: { filler: "x".repeat(256 * 1024) },
      },
    );
    const ledger = new EvidenceLedger({
      maximumRepresentationBytes: 64 * 1024,
    });
    const attempts: Evidence[] = [];
    const request = new McpToolRequest(1, contract.name);
    request.deliverySelection = {
      detail: undefined,
      pageable: true,
      record: (value) => {
        attempts.push(value);
        return ledger.record(value);
      },
    };
    const delivery = createToolResultDelivery(64 * 1024 * 1024);
    const result = await runMcpToolRequest(request, () => {
      if (code === "cancelled")
        return delivery.toPartialErrorToolResult(
          cancelledBy(
            contract.name,
            OwnerCancellation.ownerClosed,
          ).retainPartialObservation(evidence),
          false,
          (value) => ledger.record(value),
        );
      const refused = ledger.record(evidence);
      expect(refused.ok).toBe(false);
      return delivery.toSummarizableEvidenceToolResult(
        evidence,
        contract,
        refused,
        undefined,
        (summary) => ledger.record(summary),
      );
    });
    expect(attempts).toEqual([]);
    expect(result.content.map(({ type }) => type)).toEqual(["text"]);
    const { error } = parseMcpToolError(result);
    expect(error.code).toBe(code);
    expect(error.details).toMatchObject({
      partial_observation: {
        kind: "unretained-evidence",
        evidence: { evidence_id: evidence.evidence_id },
      },
    });
    const capacity = { operation: "record_evidence", resource: "capacity" };
    if (code === "cancelled")
      expect(error.details).toMatchObject({
        retention_error: { code: "resource_constraint", details: capacity },
      });
    else
      expect(error.details).toMatchObject({
        ...capacity,
        reason:
          "The investigation's retained representation allowance is exhausted.",
        reported_limits: { maximum_representation_bytes: 64 * 1024 },
      });
    expect(ledger.statistics().evidenceRecords).toBe(0);
  },
);

it("reuses a completed link measurement only for the same immutable record", async () => {
  const evidence = await largeEntropyEvidence();
  const size = Buffer.byteLength(JSON.stringify(evidence), "utf8");
  const budget = 2 * size + 1024;
  const serialize = vi.spyOn(jsonSerialization, "jsonParts");
  try {
    const link = await retainedEvidenceLinkCooperatively(
      evidence,
      size,
      budget,
    );
    expect(link).toMatchObject({
      size,
      uri: retainedEvidenceUri(evidence.evidence_id),
    });
    expect(serialize).not.toHaveBeenCalled();
    const tighterLink = await retainedEvidenceLinkCooperatively(
      evidence,
      size,
      budget - 1,
    );
    expect(tighterLink).toEqual(link);
    expect(serialize).toHaveBeenCalledExactlyOnceWith(evidence);
    serialize.mockClear();
    await expect(
      retainedEvidenceLinkCooperatively(evidence, size, budget - 1),
    ).resolves.toEqual(link);
    expect(serialize).not.toHaveBeenCalled();
    const reportedSize = Math.floor(MCP_RESULT_STRING_LIMIT / 2) + 1;
    const other = structuredClone(evidence);
    await retainedEvidenceLinkCooperatively(
      other,
      reportedSize,
      2 * reportedSize + 1024,
    );
    expect(serialize).toHaveBeenCalledExactlyOnceWith(other);
    const read = await readRetainedEvidenceResource(
      new URL(link!.uri),
      evidence.evidence_id,
      { lookup: () => evidence, budgetBytes: budget },
      new AbortController().signal,
    );
    expect(read.contents[0]).toMatchObject({ text: JSON.stringify(evidence) });
  } finally {
    serialize.mockRestore();
  }
});

it.each(["before sizing", "during sizing", "before publication"] as const)(
  "leaves an over-budget MCP failure unretained when cancelled %s",
  async (when) => {
    const ledger = new EvidenceLedger();
    const request = new McpToolRequest(1, contract.name);
    request.deliverySelection = {
      detail: undefined,
      pageable: true,
      record: (value) => ledger.record(value),
    };
    const failure = new AnalysisResourceConstraintError(
      contract.name,
      "capacity",
      "The fixture stopped with a large diagnostic.",
      {
        rows: Array.from({ length: 4000 }, (_, offset) => ({
          offset,
          name: `row-${String(offset)}`,
        })),
      },
    );
    const started = vi.fn();
    const exhausted = vi.fn();
    const closed = vi.fn();
    const jsonParts = jsonSerialization.jsonParts;
    const serialize = vi
      .spyOn(jsonSerialization, "jsonParts")
      .mockImplementation(function* (value, pretty) {
        if (
          value === null ||
          typeof value !== "object" ||
          !("error" in value)
        ) {
          yield* jsonParts(value, pretty);
          return;
        }
        started();
        try {
          yield* jsonParts(value, pretty);
          exhausted();
        } finally {
          closed();
        }
      });
    const cancel = () => request.cancel(OwnerCancellation.ownerClosed);
    const boundedFailureSummarySteps =
      agentBudgetFailure.boundedFailureSummarySteps;
    const summarize = vi
      .spyOn(agentBudgetFailure, "boundedFailureSummarySteps")
      .mockImplementation((...args) => {
        if (when === "before publication") setImmediate(cancel);
        return boundedFailureSummarySteps(...args);
      });
    if (when === "before sizing") cancel();
    const dispatched =
      when === "during sizing"
        ? new Promise<void>((resolve) => {
            setImmediate(() => {
              cancel();
              resolve();
            });
          })
        : Promise.resolve();
    try {
      const result = await runMcpToolRequest(request, () =>
        createToolResultDelivery(64 * 1024 * 1024, {
          [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(
            MINIMUM_AGENT_RESULT_BUDGET_BYTES,
          ),
        }).toErrorToolResult(failure, false),
      );
      await dispatched;

      expect(ledger.statistics().evidenceRecords).toBe(0);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([]);
      expect(started).toHaveBeenCalledTimes(when === "before sizing" ? 0 : 1);
      expect(exhausted).toHaveBeenCalledTimes(
        when === "before publication" ? 1 : 0,
      );
      expect(summarize).toHaveBeenCalledTimes(
        when === "before publication" ? 1 : 0,
      );
      expect(closed).toHaveBeenCalledTimes(when === "before sizing" ? 0 : 1);
    } finally {
      await dispatched;
      serialize.mockRestore();
      summarize.mockRestore();
    }
  },
);

it("stops sizing diagnostic details before the next field when a failure summary is cancelled", async () => {
  const budget = 128 * 1024;
  const ledger = new EvidenceLedger();
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = {
    detail: undefined,
    pageable: true,
    record: (value) => ledger.record(value),
  };
  const failure = new AnalysisResourceConstraintError(
    contract.name,
    "capacity",
    "The fixture stopped with large diagnostics.",
    {
      fixture: "rows",
      rows: Array.from({ length: 6000 }, (_, offset) => ({
        offset,
        name: `budget-row-${String(offset)}`,
      })),
    },
  ).retainDiagnostics({ fixture: "next" });
  expect(
    Buffer.byteLength(JSON.stringify(failure.reportedLimits)),
  ).toBeGreaterThan(budget);
  const nextField = vi.fn();
  let scannedBytes = 0;
  let cancellation: NodeJS.Immediate | undefined;
  const watchField = (value: unknown): boolean => {
    if (!isRecord(value)) return false;
    if (value.fixture === "next") nextField();
    if (value.fixture !== "rows") return false;
    cancellation ??= setImmediate(() =>
      request.cancel(OwnerCancellation.ownerClosed),
    );
    return true;
  };
  const size = jsonValueSizing.jsonValueByteLength;
  const measure = vi
    .spyOn(jsonValueSizing, "jsonValueByteLength")
    .mockImplementation((value, limit) => {
      const watched = watchField(value);
      const bytes = size(value, limit);
      if (watched) scannedBytes += bytes;
      return bytes;
    });
  const jsonParts = jsonSerialization.jsonParts;
  const serialize = vi
    .spyOn(jsonSerialization, "jsonParts")
    .mockImplementation(function* (value, pretty) {
      const watched = watchField(value);
      for (const part of jsonParts(value, pretty)) {
        if (watched) scannedBytes += Buffer.byteLength(part);
        yield part;
      }
    });
  try {
    const result = await runMcpToolRequest(request, () =>
      createToolResultDelivery(64 * 1024 * 1024, {
        [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(budget),
      }).toErrorToolResult(failure, false),
    );
    expect(result.content).toEqual([]);
    expect(ledger.statistics().evidenceRecords).toBe(0);
    expect(scannedBytes).toBeGreaterThan(0);
    expect(scannedBytes).toBeLessThan(budget - 1024);
    expect(nextField).not.toHaveBeenCalled();
  } finally {
    if (cancellation !== undefined) clearImmediate(cancellation);
    serialize.mockRestore();
    measure.mockRestore();
  }
});

it.each([false, true])(
  "sizes a retained MCP failure link with cancellation %s",
  async (cancelDuringSizing) => {
    const ledger = new EvidenceLedger();
    const request = new McpToolRequest(1, contract.name);
    let retained: Evidence | undefined;
    let cancellation: Promise<void> | undefined;
    request.deliverySelection = {
      detail: undefined,
      pageable: true,
      record: (value) => {
        const result = ledger.record(value);
        if (!result.ok) return result;
        retained = value;
        if (cancelDuringSizing) {
          cancellation = new Promise<void>((resolve) => {
            setImmediate(() => {
              request.cancel(OwnerCancellation.ownerClosed);
              resolve();
            });
          });
        }
        return result;
      },
    };
    const started = vi.fn();
    const exhausted = vi.fn();
    const closed = vi.fn();
    const jsonParts = jsonSerialization.jsonParts;
    const serialize = vi
      .spyOn(jsonSerialization, "jsonParts")
      .mockImplementation(function* (value, pretty) {
        if (retained === undefined || value !== retained) {
          yield* jsonParts(value, pretty);
          return;
        }
        started();
        try {
          yield* jsonParts(value, pretty);
          exhausted();
        } finally {
          closed();
        }
      });
    try {
      const result = await runMcpToolRequest(request, () =>
        createToolResultDelivery(8 * 1024 * 1024, {
          [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(
            MINIMUM_AGENT_RESULT_BUDGET_BYTES,
          ),
        }).toErrorToolResult(
          new AnalysisResourceConstraintError(
            contract.name,
            "capacity",
            "The fixture stopped with a large diagnostic.",
            { diagnostic: "details ".repeat(32_768) },
          ),
          false,
        ),
      );
      await cancellation;
      if (retained === undefined)
        throw new Error("The failure was not retained.");
      expect(retained.operation).toBe("mcp_tool_error");
      expect(ledger.forAnalysis(retained.evidence_id)).toEqual(retained);
      expect(result.isError).toBe(true);
      const link = result.content.find(({ type }) => type === "resource_link");
      if (cancelDuringSizing) {
        expect(link).toBeUndefined();
        expect(started).toHaveBeenCalledOnce();
        expect(exhausted).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalledOnce();
      } else {
        expect(link).toMatchObject({
          uri: retainedEvidenceUri(retained.evidence_id),
          size: Buffer.byteLength(JSON.stringify(retained), "utf8"),
        });
      }
    } finally {
      await cancellation;
      serialize.mockRestore();
    }
  },
);

it("keeps an intact short remediation action when bounding an over-budget MCP failure message", async () => {
  const ledger = new EvidenceLedger();
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = {
    detail: undefined,
    pageable: true,
    record: (value) => ledger.record(value),
  };
  const remediation = "Reduce the requested range and retry.";
  const result = await runMcpToolRequest(request, () =>
    createToolResultDelivery(64 * 1024 * 1024, {
      [AGENT_RESULT_BUDGET_ENVIRONMENT]: String(
        MINIMUM_AGENT_RESULT_BUDGET_BYTES,
      ),
    }).toErrorToolResult(
      new AnalysisResourceConstraintError(
        contract.name,
        "capacity",
        `Budget failure diagnostic: ${"d".repeat(12_000)}`,
        null,
        { remediationAction: remediation },
      ),
      false,
    ),
  );
  expect(result.isError).toBe(true);
  const text = (result.content[0] as { readonly text: string }).text;
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
    MINIMUM_AGENT_RESULT_BUDGET_BYTES,
  );
  const { error } = JSON.parse(text) as {
    readonly error: {
      readonly message: string;
      readonly remediation: { readonly action: string };
      readonly details: { readonly truncated_fields?: readonly string[] };
    };
  };
  expect(error.message.endsWith("…")).toBe(true);
  expect(error.remediation.action).toBe(remediation);
  expect(error.details.truncated_fields).toEqual(["message"]);
  expect(ledger.statistics().evidenceRecords).toBe(1);
});
