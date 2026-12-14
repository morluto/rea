import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import * as jsonSerialization from "../domain/jsonSerialization.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { EvidenceLedger } from "../application/investigation/EvidenceLedger.js";
import { createByteEntropyService } from "../composition/binaryDiagnostics/byteEntropy.js";
import { toolContract } from "../contracts/toolContracts.js";
import {
  AGENT_RESULT_BUDGET_ENVIRONMENT,
  PARTIAL_OBSERVATION_DELIVERY,
} from "../domain/agentResultBudget.js";
import {
  AnalysisResourceConstraintError,
  cancelledBy,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import {
  DEFAULT_AGENT_RESULT_BUDGET_BYTES,
  MAXIMUM_AGENT_RESULT_BUDGET_BYTES,
  MINIMUM_AGENT_RESULT_BUDGET_BYTES,
} from "../domain/analysisResourceLimits.js";

/** In range, and far below the complete entropy Evidence. */
const VALID_SEED_BYTES = 8192;
import { createEvidence, type Evidence } from "../domain/evidence.js";
import { err } from "../domain/result.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import { McpToolRequest, runMcpToolRequest } from "./McpToolRequest.js";
import { ToolResultDelivery } from "./ToolResultDelivery.js";
import { measureMcpResultWithinBudget } from "./toolResultEncoding.js";
import {
  readRetainedEvidenceResource,
  retainedEvidenceReadFits,
  retainedEvidenceUri,
} from "./retainedEvidenceResource.js";

const contract = toolContract("inspect_byte_entropy");

/** Complete entropy Evidence far over the default agent budget. */
const largeEntropyEvidence = async (): Promise<Evidence> => {
  const root = await createTestTempDirectory("rea-delivery-budget-");
  const path = join(root, "bytes");
  await writeFile(path, randomBytes(1024 * 1024));
  const inspected = await createByteEntropyService().inspect({
    path,
    block_size: 256,
  });
  if (!inspected.ok) throw inspected.error;
  return inspected.value;
};

/** Deliver as a request whose caller omitted `detail`. */
const deliver = (
  delivery: ToolResultDelivery,
  evidence: Evidence,
  ledger: EvidenceLedger,
) => {
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = { detail: undefined, pageable: true };
  return runMcpToolRequest(request, () =>
    delivery.toEvidenceToolResult(
      evidence,
      contract,
      ledger.record(evidence),
      undefined,
      (summary) => ledger.record(summary),
    ),
  );
};

/** The delivery facts inside a budget-replaced structured result. */
const deliveryOf = (result: { readonly structuredContent?: unknown }) =>
  (result.structuredContent as { readonly delivery?: unknown }).delivery;

const frameBytes = (result: unknown): number => {
  const measured = measureMcpResultWithinBudget(
    result,
    Number.MAX_SAFE_INTEGER,
  );
  if (!measured.ok) throw new Error("unbounded measurement failed");
  return measured.bytes;
};

it("counts the delivery facts and the link in the frame check, at the exact boundary", async () => {
  const evidence = await largeEntropyEvidence();
  const unlimited = deliver(
    new ToolResultDelivery(1024 * 1024 * 1024),
    evidence,
    new EvidenceLedger(),
  );
  expect(unlimited.isError).not.toBe(true);
  expect(deliveryOf(unlimited)).toBeDefined();
  // Frames near the summary's size are far below the complete record, so
  // they carry no resource link: measure the response without it.
  expect(unlimited.content.at(-1)?.type).toBe("resource_link");
  const total = frameBytes({
    ...unlimited,
    content: unlimited.content.slice(0, -1),
  });

  // A frame budget one byte short of the complete response refuses it with
  // recovery instead of sending an oversized frame.
  const short = deliver(
    new ToolResultDelivery(total - 1 + 1024),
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

  // With room for the frame the response is sent, and the whole frame,
  // delivery facts included, fits the frame budget.
  const roomy = new ToolResultDelivery(total + 1024);
  const sent = deliver(roomy, evidence, new EvidenceLedger());
  expect(sent.isError).not.toBe(true);
  expect(frameBytes(sent)).toBeLessThanOrEqual(roomy.resultBudgetBytes);
});

it("reads the budget seed from the environment the server captured, not the process", async () => {
  const evidence = await largeEntropyEvidence();
  const previous = process.env[AGENT_RESULT_BUDGET_ENVIRONMENT];
  // The ambient seed would raise the budget; the captured one keeps the default.
  process.env[AGENT_RESULT_BUDGET_ENVIRONMENT] = String(10 * 1024 * 1024);
  try {
    const defaulted = deliver(
      new ToolResultDelivery(64 * 1024 * 1024),
      evidence,
      new EvidenceLedger(),
    );
    expect(deliveryOf(defaulted)).toMatchObject({
      budget_bytes: DEFAULT_AGENT_RESULT_BUDGET_BYTES,
      budget_source: "default",
    });
    const seeded = deliver(
      new ToolResultDelivery(
        64 * 1024 * 1024,
        undefined,
        undefined,
        // A valid seed below the result size, so the seed itself decides.
        String(VALID_SEED_BYTES),
      ),
      evidence,
      new EvidenceLedger(),
    );
    expect(deliveryOf(seeded)).toMatchObject({
      budget_bytes: VALID_SEED_BYTES,
      budget_source: "setting",
    });
    // An out-of-range seed is rejected rather than defaulted: unbudgeted.
    const invalid = deliver(
      new ToolResultDelivery(
        64 * 1024 * 1024,
        undefined,
        undefined,
        String(MAXIMUM_AGENT_RESULT_BUDGET_BYTES + 1),
      ),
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
      new ToolResultDelivery(
        64 * 1024 * 1024,
        undefined,
        undefined,
        seed,
      ).toErrorToolResult(failure(), false),
    );
  };

  const ledger = new EvidenceLedger();
  const budgeted = errorOf(deliverFailure((value) => ledger.record(value)));
  expect(budgeted.details.partial_observation).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: { parent_evidence_id: evidence.evidence_id },
  });
  expect(budgeted.details[PARTIAL_OBSERVATION_DELIVERY]).toMatchObject({
    evidence_id: evidence.evidence_id,
    retained: "session",
  });
  // The complete partial Evidence is retained exactly, before its summary.
  expect(ledger.forAnalysis(evidence.evidence_id)).toEqual(evidence);

  // A partial that fits beside the failure's own facts stays inline: the
  // failure is measured without it, so the partial is counted once.
  const partialBytes = Buffer.byteLength(JSON.stringify(evidence));
  const roomy = errorOf(
    deliverFailure(
      (value) => new EvidenceLedger().record(value),
      String(partialBytes + 4096),
    ),
  );
  expect(roomy.details).not.toHaveProperty(PARTIAL_OBSERVATION_DELIVERY);
  expect(roomy.details.partial_observation).toEqual(
    JSON.parse(JSON.stringify(evidence)),
  );

  // Without a session writer nothing can be retained: it stays inline.
  const inline = errorOf(deliverFailure(undefined));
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
  const linked = deliver(
    new ToolResultDelivery(64 * 1024 * 1024),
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
    const read = readRetainedEvidenceResource(
      uri,
      evidence.evidence_id,
      lookup,
      64 * 1024 * 1024,
    );
    expect((read.contents[0] as { text: string }).text).toBe(
      JSON.stringify(evidence),
    );
    expect(serialize).toHaveBeenCalledExactlyOnceWith(evidence);
  } finally {
    serialize.mockRestore();
  }

  // The record's JSON fits the frame but its escaped read does not: no link
  // is offered, since the read would refuse it.
  const escaped = new ToolResultDelivery(completeBytes + 1024 + 2048);
  expect(escaped.resultBudgetBytes).toBeGreaterThanOrEqual(completeBytes);
  expect(retainedEvidenceReadFits(evidence, escaped.resultBudgetBytes)).toBe(
    false,
  );
  const escapedResult = deliver(escaped, evidence, new EvidenceLedger());
  expect(escapedResult.isError).not.toBe(true);
  expect(escapedResult.content.map(({ type }) => type)).toEqual(["text"]);
  // REA's single-string limit bounds a read as well as its bytes.
  expect(retainedEvidenceReadFits(evidence, 64 * 1024 * 1024)).toBe(true);
  expect(
    retainedEvidenceReadFits(evidence, 64 * 1024 * 1024, completeBytes),
  ).toBe(false);

  // A frame that holds the summary but not the complete record: the cursor
  // alone recovers it, and a read names that cursor.
  const narrow = new ToolResultDelivery(completeBytes);
  const unlinked = deliver(narrow, evidence, new EvidenceLedger());
  expect(unlinked.isError).not.toBe(true);
  expect(unlinked.content.map(({ type }) => type)).toEqual(["text"]);
  expect(() =>
    readRetainedEvidenceResource(
      uri,
      evidence.evidence_id,
      lookup,
      narrow.resultBudgetBytes,
    ),
  ).toThrow(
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

it("names the bound a refused retained read crossed: REA's string limit before the byte budget", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  expect(ledger.record(evidence).ok).toBe(true);
  const lookup = (id: string) => ledger.forAnalysis(id);
  const uri = new URL(retainedEvidenceUri(evidence.evidence_id));
  const completeBytes = Buffer.byteLength(JSON.stringify(evidence));
  const refusal = (budgetBytes: number, stringLimit?: number) => {
    try {
      readRetainedEvidenceResource(
        uri,
        evidence.evidence_id,
        lookup,
        budgetBytes,
        stringLimit,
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

  // A budget the record exceeds is named, worded as before.
  const narrow = refusal(completeBytes);
  expect(narrow.data).toMatchObject({
    constraint: "receive-buffer",
    result_budget_bytes: completeBytes,
    next,
  });
  expect(narrow.message).toBe(
    `Evidence ${evidence.evidence_id} is larger than one MCP response on this connection (${String(completeBytes)} bytes). ${paging}`,
  );

  // The byte budget holds the record, but REA's string limit does not: the
  // refusal names that limit, which no response budget raises, and pages the
  // record with the same cursor.
  const roomy = 64 * 1024 * 1024;
  const long = refusal(roomy, completeBytes);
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

  // One part that crosses both bounds names the string limit.
  const both = refusal(2048, 2048);
  expect(both.data).toMatchObject({ constraint: "string-length" });
  expect(both.message).toContain(
    "REA's reserved single-string limit is 2048 UTF-16 code units",
  );
});

it("summarizes a failure with an oversized observation and still links its partial", async () => {
  const evidence = await largeEntropyEvidence();
  const ledger = new EvidenceLedger();
  // One read of the partial fits this frame; the other observation does not.
  const delivery = new ToolResultDelivery(1024 * 1024);
  const request = new McpToolRequest(1, contract.name);
  request.deliverySelection = {
    detail: undefined,
    pageable: true,
    record: (value) => ledger.record(value),
  };
  const result = runMcpToolRequest(request, () =>
    delivery.toErrorToolResult(
      new AnalysisResourceConstraintError(
        contract.name,
        "capacity",
        "The fixture stopped after completing its observation.",
        null,
        { partialObservation: evidence },
      ),
      false,
      // Too large for the agent budget and the frame: the failure is
      // retained whole and summarized without it.
      {
        completed_observation: {
          kind: "unretained-evidence",
          evidence: { filler: "x".repeat(2 * 1024 * 1024) },
        },
      },
    ),
  );
  // The retained failure is too large for one read, so the partial, which
  // fits, is the linked record.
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
  const result = deliver(
    new ToolResultDelivery(64 * 1024 * 1024),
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
  const deliverWith = (
    budgeted: typeof contract,
    recordSummary: EvidenceLedger["record"],
  ) => {
    const request = new McpToolRequest(1, budgeted.name);
    request.deliverySelection = { detail: undefined, pageable: true };
    const ledger = new EvidenceLedger();
    return runMcpToolRequest(request, () =>
      new ToolResultDelivery(64 * 1024 * 1024).toEvidenceToolResult(
        evidence,
        budgeted,
        ledger.record(evidence),
        undefined,
        recordSummary,
      ),
    );
  };
  const expectComplete = (result: {
    readonly isError?: boolean | undefined;
    readonly structuredContent?: unknown;
  }) => {
    expect(result.isError).not.toBe(true);
    expect(deliveryOf(result)).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      evidence_id: evidence.evidence_id,
    });
  };
  // Only the complete record satisfies this output schema.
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
  expectComplete(
    deliverWith(completeOnly, (summary) =>
      new EvidenceLedger().record(summary),
    ),
  );
});

it("tells the caller not to repeat a retained call that had effects", async () => {
  const evidence = await largeEntropyEvidence();
  const remediation = (budgeted: typeof contract): string => {
    const ledger = new EvidenceLedger();
    const result = new ToolResultDelivery(64 * 1024).toEvidenceToolResult(
      evidence,
      budgeted,
      ledger.record(evidence),
    );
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
  expect(remediation(effectful)).toContain("Do not repeat the completed call");
  expect(remediation(contract)).not.toContain(
    "Do not repeat the completed call",
  );
});

it("does not try to retain a refused-evidence capacity failure that is over the budget", () => {
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: contract.name,
      parameters: {},
      result: { filler: "x".repeat(256 * 1024) },
    },
  );
  // An allowance too small for the analysis Evidence: the ledger refuses it
  // and the refusal carries that Evidence unretained.
  const ledger = new EvidenceLedger({ maximumRepresentationBytes: 64 * 1024 });
  const refused = ledger.record(evidence);
  expect(refused.ok).toBe(false);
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
  const result = runMcpToolRequest(request, () =>
    new ToolResultDelivery(64 * 1024 * 1024).toEvidenceToolResult(
      evidence,
      contract,
      refused,
      undefined,
      (summary) => ledger.record(summary),
    ),
  );
  // The failure embeds the refused Evidence, so it could never fit where that
  // Evidence did not: it is not hashed or offered to the ledger.
  expect(attempts).toEqual([]);
  expect(result.isError).toBe(true);
  expect(result.content.map(({ type }) => type)).toEqual(["text"]);
  const { error } = JSON.parse(
    (result.content[0] as { text: string }).text,
  ) as {
    readonly error: {
      readonly code: string;
      readonly details: Record<string, unknown>;
    };
  };
  expect(error.code).toBe("resource_constraint");
  expect(error.details).toMatchObject({
    operation: "record_evidence",
    resource: "capacity",
    reason:
      "The investigation's retained representation allowance is exhausted.",
    reported_limits: { maximum_representation_bytes: 64 * 1024 },
  });
  // Delivered as before: the refused Evidence stays on the failure, unretained.
  expect(error.details.partial_observation).toMatchObject({
    kind: "unretained-evidence",
    evidence: { evidence_id: evidence.evidence_id },
  });
  expect(ledger.statistics().evidenceRecords).toBe(0);
});

it("does not try to retain a cancelled call's failure whose over-budget partial the ledger refused", () => {
  const partial = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: contract.name,
      parameters: {},
      result: { filler: "x".repeat(256 * 1024) },
    },
  );
  const ledger = new EvidenceLedger({ maximumRepresentationBytes: 64 * 1024 });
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
  const result = runMcpToolRequest(request, () =>
    new ToolResultDelivery(64 * 1024 * 1024).toPartialErrorToolResult(
      cancelledBy(
        contract.name,
        OwnerCancellation.ownerClosed,
      ).retainPartialObservation(partial),
      false,
      (value) => ledger.record(value),
    ),
  );
  // The failure embeds the refused partial, so it could never fit where the
  // partial did not: only the partial itself was offered to the ledger.
  expect(attempts).toEqual([]);
  expect(result.isError).toBe(true);
  expect(result.content.map(({ type }) => type)).toEqual(["text"]);
  const { error } = JSON.parse(
    (result.content[0] as { text: string }).text,
  ) as {
    readonly error: {
      readonly code: string;
      readonly details: Record<string, unknown>;
    };
  };
  expect(error.code).toBe("cancelled");
  expect(error.details.partial_observation).toMatchObject({
    kind: "unretained-evidence",
    evidence: { evidence_id: partial.evidence_id },
  });
  expect(error.details.retention_error).toMatchObject({
    code: "resource_constraint",
    details: { operation: "record_evidence", resource: "capacity" },
  });
  expect(ledger.statistics().evidenceRecords).toBe(0);
});
