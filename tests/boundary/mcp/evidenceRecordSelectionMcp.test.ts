import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { inspectEvidenceBundle } from "../../../src/application/investigation/InspectEvidenceBundle.js";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import * as operationIndex from "../../../src/domain/appendToMapList.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import {
  MCP_TRANSPORT_EVIDENCE_RECORDS,
  MCP_TRANSPORT_EVIDENCE_SUMMARY,
} from "../../../src/domain/analysisErrorPresentation.js";
import {
  EVIDENCE_RECORD_SELECTION_LIMIT,
  EVIDENCE_SUMMARY_SELECTION_LIMIT,
  evidenceBundleSummarySchema,
  evidenceRecordSelectionSchema,
  type EvidenceRecordFilters,
} from "../../../src/domain/evidenceRecordSummary.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { waitFor } from "../../support/testWait.js";
import { phaseArrival } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const GHIDRA = { id: "ghidra", name: "Ghidra", version: "12.1.4" };
const target = (letter: string) => ({
  path: `/fixtures/${letter}.macho`,
  format: "mach-o" as const,
  sha256: letter.repeat(64),
});

const annotation = (letter: string, name: string) =>
  createEvidence(target(letter), GHIDRA, {
    operation: "annotate_native_function",
    parameters: { procedure: "0x100000430", name },
    result: { procedure: { address: "0x100000430", name }, comment: "audit" },
  });
const annotatedA = annotation("a", "audit_entry");
const annotatedB = annotation("b", "other_entry");
const pseudocode = createEvidence(target("a"), GHIDRA, {
  operation: "procedure_pseudo_code",
  parameters: { procedure: "0x100000430" },
  result: "int audit_entry(void) { return 0; }",
});
const unretainedSource = createEvidence(target("a"), GHIDRA, {
  operation: "xrefs",
  parameters: { address: "0x100000430" },
  result: [],
});
const trace = createEvidence(target("a"), GHIDRA, {
  operation: "trace_feature",
  parameters: { feature: "audit" },
  result: { references: 1 },
  evidenceLinks: [pseudocode.evidence_id, unretainedSource.evidence_id],
});
const LEDGER = [annotatedA, pseudocode, annotatedB, trace];
type Record_ = (typeof LEDGER)[number];
const canonical = (records: readonly Record_[]) =>
  [...records].sort((left, right) =>
    left.evidence_id < right.evidence_id ? -1 : 1,
  );

const connect = async (
  options: {
    readonly profile?: "compact";
    readonly maximumResponseBytes?: number;
    readonly records?: readonly ReturnType<typeof createEvidence>[];
  } = {},
) => {
  const session = createTestBinarySession(() => {
    throw new Error("Record selection must not open a provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "evidence-record-selection", version: "1" },
    schemaValidator: schemaValidation,
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_OUTPUT_SCHEMA_PROFILE: options.profile ?? "compact",
      },
      ...(options.maximumResponseBytes === undefined
        ? {}
        : { delivery: createToolResultDelivery(options.maximumResponseBytes) }),
    },
  });
  for (const record of options.records ?? LEDGER)
    expect(session.recordEvidence(record).ok).toBe(true);
  const definitions = (await client.listTools()).tools.filter(
    (tool) => tool.name === "get_evidence_bundle",
  );
  if (definitions.length !== 1 || definitions[0]?.outputSchema === undefined)
    throw new Error("Expected one advertised evidence-bundle output schema");
  const toolDefinition = definitions[0];
  const reply = (args: Record<string, unknown>, signal?: AbortSignal) =>
    client.callTool(
      { name: "get_evidence_bundle", arguments: args },
      {
        toolDefinition: withCanonicalOutputSchema(toolDefinition),
        ...(signal === undefined ? {} : { signal }),
      },
    );
  const select = async (args: Record<string, unknown>) => {
    const result = await reply({ detail: "records", ...args });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return {
      selection: evidenceRecordSelectionSchema.parse(
        z.object({ result: z.unknown() }).parse(result.structuredContent)
          .result,
      ),
    };
  };
  return { client, session, reply, select };
};

const denseLinkIds = Array.from(
  { length: 768 },
  (_, index) => `ev_${(index + 1).toString(16).padStart(64, "0")}`,
);

const recordWithLinks = (evidenceLinks: readonly string[]) =>
  createEvidence(target("a"), GHIDRA, {
    operation: "trace_feature",
    parameters: { feature: "selected-record-links" },
    result: { inspected: 1 },
    evidenceLinks,
  });

it("cancels while indexing retained records for an operation-filtered summary", async () => {
  const records = Array.from({ length: 520 }, (_, index) =>
    createEvidence(target("a"), GHIDRA, {
      operation: index < 2 ? "address_name" : "trace_feature",
      parameters: { address: `0x${(0x2000 + index).toString(16)}` },
      result: { index },
    }),
  );
  const { client, reply } = await connect({ records });
  const fixtureIds = new Set(records.map((record) => record.evidence_id));
  const args = {
    detail: "summary",
    filters: { operation: "address_name" },
    limit: 1,
  };
  const controller = new AbortController();
  const append = operationIndex.appendToMapList;
  let visited = 0;
  const indexing = vi
    .spyOn(operationIndex, "appendToMapList")
    .mockImplementation((...args) => {
      const record = args[2];
      if (
        typeof record === "object" &&
        record !== null &&
        "evidence_id" in record &&
        typeof record.evidence_id === "string" &&
        fixtureIds.has(record.evidence_id) &&
        ++visited === 1
      )
        setImmediate(() =>
          controller.abort(new Error("cancel operation index")),
        );
      return append(...args);
    });
  const observed = observeToolCall("get_evidence_bundle", { kind: "none" });
  const summarize = async () => {
    const result = await reply(args);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return evidenceBundleSummarySchema.parse(
      z.object({ result: z.unknown() }).parse(result.structuredContent).result,
    );
  };
  try {
    const outcome = await reply(args, controller.signal).then(
      () => "completed",
      (error: unknown) => error,
    );
    await observed.settled(
      new Promise<never>(() => undefined),
      "cancelled operation index",
    );
    expect.soft(visited).toBeGreaterThan(0);
    expect.soft(visited).toBeLessThan(records.length);
    expect(outcome).toMatchObject({
      message: expect.stringContaining("cancel operation index"),
    });
    expect(observed.replies).toHaveLength(0);
    const interruptedVisits = visited;
    const completed = await summarize();
    expect(completed).toMatchObject({
      total_retained_records: records.length,
      matching_records: 2,
      records: [
        { evidence_id: canonical(records.slice(0, 2))[0]!.evidence_id },
      ],
      page: { next_offset: 1 },
    });
    expect(visited - interruptedVisits).toBe(records.length);
    const completedVisits = visited;
    expect(await summarize()).toEqual(completed);
    expect(visited).toBe(completedVisits);
  } finally {
    controller.abort();
    indexing.mockRestore();
    observed.restore();
    await client.close();
  }
});

it("interrupts direct-link membership for one selected record on SDK cancellation", async () => {
  const links = [
    ...denseLinkIds.toReversed(),
    pseudocode.evidence_id,
    denseLinkIds[0]!,
  ];
  const parent = recordWithLinks(links);
  const { client, session, reply, select } = await connect({
    records: [parent, pseudocode],
  });
  const args = { filters: { evidence_id: parent.evidence_id }, limit: 1 };
  const original = session.evidenceForAnalysis(parent.evidence_id);
  expect(original).toBeDefined();
  const controller = new AbortController();
  const reason = new Error("cancel selected record link membership");
  const queued = phaseArrival();
  const dispatched = phaseArrival();
  const hasEvidence = session.hasEvidence.bind(session);
  const membership = vi
    .spyOn(session, "hasEvidence")
    .mockImplementationOnce((id) => {
      setImmediate(() => {
        controller.abort(reason);
        dispatched.arrive();
      });
      queued.arrive();
      return hasEvidence(id);
    });
  const observed = observeToolCall("get_evidence_bundle", { kind: "none" });
  try {
    const pending = reply(
      { detail: "records", ...args },
      controller.signal,
    ).then(
      () => "completed",
      (error: unknown) => error,
    );
    await queued.reached(pending, "queue selected record cancellation");
    const waiting = new Promise<never>(() => undefined);
    await dispatched.reached(waiting, "dispatch selected record cancellation");
    const outcome = await pending;
    await observed.settled(waiting, "cancelled selected record request");
    expect.soft(membership.mock.calls.length).toBeGreaterThan(0);
    expect.soft(membership.mock.calls.length).toBeLessThan(denseLinkIds.length);
    expect.soft(outcome).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    expect.soft(observed.replies).toEqual([]);
    expect(session.evidenceForAnalysis(parent.evidence_id)).toBe(original);
  } finally {
    controller.abort();
    membership.mockRestore();
    observed.restore();
  }
  await expect(client.ping()).resolves.toEqual({});
  const { selection } = await select(args);
  expect(selection).toMatchObject({
    matching_records: 1,
    next_offset: null,
    records: [parent],
    missing_evidence_links: denseLinkIds,
  });
});

it("retains the initial membership while a selected record's links are checked", async () => {
  const parent = recordWithLinks([
    ...denseLinkIds,
    unretainedSource.evidence_id,
  ]);
  const { session, select } = await connect({ records: [parent] });
  const args = { filters: { evidence_id: parent.evidence_id }, limit: 1 };
  const appended = phaseArrival();
  let added: boolean | undefined;
  const hasEvidence = session.hasEvidence.bind(session);
  const membership = vi
    .spyOn(session, "hasEvidence")
    .mockImplementationOnce((id) => {
      setImmediate(() => {
        added = session.recordEvidence(unretainedSource).ok;
        appended.arrive();
      });
      return hasEvidence(id);
    });
  try {
    const pending = select(args);
    await appended.reached(
      pending,
      "append Evidence during membership selection",
    );
    expect(added).toBe(true);
    const { selection } = await pending;
    expect(selection).toMatchObject({
      total_retained_records: 1,
      missing_evidence_links: [
        ...denseLinkIds,
        unretainedSource.evidence_id,
      ].sort(),
    });
    expect((await select(args)).selection).toMatchObject({
      total_retained_records: 2,
      missing_evidence_links: denseLinkIds,
    });
  } finally {
    membership.mockRestore();
  }
});

it.each(["records", "summary"] as const)(
  "stops scanning filtered %s pages on SDK cancellation and serves the same page on retry",
  async (detail) => {
    const records = Array.from({ length: 768 }, (_, index) =>
      annotation("a", "entry_" + index),
    );
    const { client, session, reply } = await connect({ records });
    const args = { filters: { target_sha256: target("a").sha256 }, limit: 1 };
    const readPage = async () => {
      const result = await reply({ detail, ...args });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const schema =
        detail === "records"
          ? evidenceRecordSelectionSchema
          : evidenceBundleSummarySchema;
      return schema.parse(
        z.object({ result: z.unknown() }).parse(result.structuredContent)
          .result,
      );
    };
    const expected = await readPage();
    expect(expected).toMatchObject({
      total_retained_records: records.length,
      matching_records: records.length,
      records: [{ evidence_id: canonical(records)[0]!.evidence_id }],
      ...(detail === "records"
        ? { next_offset: 1 }
        : { page: { next_offset: 1 } }),
    });

    const controller = new AbortController();
    const inspection = session.evidenceInspectionRecordsSteps.bind(session);
    const ordered = session.evidenceInspectionRecords().records;
    const first = ordered[0]!;
    const last = ordered.at(-1)!;
    const readFirstSubject = vi
      .fn(() => first.subject)
      .mockImplementationOnce(() => {
        setImmediate(() =>
          controller.abort(new Error("cancelled filtered scan")),
        );
        return first.subject;
      });
    const readLastSubject = vi.fn(() => last.subject);
    const readers = new Map([
      [first.evidence_id, readFirstSubject],
      [last.evidence_id, readLastSubject],
    ]);
    const roster = vi
      .spyOn(session, "evidenceInspectionRecordsSteps")
      .mockImplementation(function* (checkpoint) {
        const snapshot = yield* inspection(checkpoint);
        return {
          ...snapshot,
          records: snapshot.records.map((record) => {
            const readSubject = readers.get(record.evidence_id);
            return readSubject === undefined
              ? record
              : {
                  ...record,
                  get subject() {
                    return readSubject();
                  },
                };
          }),
        };
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    try {
      const outcome = await reply({ detail, ...args }, controller.signal).then(
        () => "completed",
        (error: unknown) => error,
      );
      await client.ping();
      expect(readLastSubject).not.toHaveBeenCalled();
      expect(readFirstSubject).toHaveBeenCalled();
      expect(outcome).toMatchObject({
        message: expect.stringContaining("cancelled filtered scan"),
      });
      await waitFor(() =>
        expect(delivery.mock.calls[0]?.[0]).toBeInstanceOf(
          AnalysisCancelledError,
        ),
      );
      expect(await readPage()).toEqual(expected);
      expect(readLastSubject).toHaveBeenCalledOnce();
    } finally {
      delivery.mockRestore();
      roster.mockRestore();
    }
  },
);

it("keeps record counts and link membership on the same snapshot across a filtered scan", async () => {
  const records = Array.from({ length: 300 }, (_, index) =>
    createEvidence(target("a"), GHIDRA, {
      operation: "annotate_native_function",
      parameters: { procedure: "entry_" + index },
      result: { index },
      evidenceLinks: [pseudocode.evidence_id, unretainedSource.evidence_id],
    }),
  );
  const { session, select } = await connect({
    records: [...records, pseudocode],
  });
  const inspection = session.evidenceOperationInspectionSteps.bind(session);
  const roster = vi
    .spyOn(session, "evidenceOperationInspectionSteps")
    .mockImplementationOnce((operation, checkpoint) => {
      const snapshot = inspection(operation, checkpoint);
      setImmediate(() => session.recordEvidence(unretainedSource));
      return snapshot;
    });
  const args = { filters: { operation: "annotate_native_function" }, limit: 1 };
  try {
    const first = (await select(args)).selection;
    expect(first).toMatchObject({
      total_retained_records: records.length + 1,
      matching_records: records.length,
      missing_evidence_links: [unretainedSource.evidence_id],
      records: canonical(records).slice(0, 1),
      next_offset: 1,
    });
    expect((await select(args)).selection).toEqual({
      ...first,
      total_retained_records: records.length + 2,
      missing_evidence_links: [],
    });
    expect(
      (await select({ ...args, offset: records.length })).selection,
    ).toMatchObject({
      matching_records: records.length,
      records: [],
      next_offset: null,
    });
    expect(roster.mock.calls.map(([operation]) => operation)).toEqual(
      Array.from({ length: 3 }, () => args.filters.operation),
    );
  } finally {
    roster.mockRestore();
  }
});

it("keeps summary counts and link membership on the same snapshot across a filtered scan", async () => {
  const records = Array.from({ length: 300 }, (_, index) =>
    createEvidence(target("a"), GHIDRA, {
      operation: "annotate_native_function",
      parameters: { procedure: "entry_" + index },
      result: { index },
      evidenceLinks: [pseudocode.evidence_id, unretainedSource.evidence_id],
    }),
  );
  const { session, reply } = await connect({
    records: [...records, pseudocode],
  });
  const inspection = session.evidenceOperationInspectionSteps.bind(session);
  const roster = vi
    .spyOn(session, "evidenceOperationInspectionSteps")
    .mockImplementationOnce((operation, checkpoint) => {
      const snapshot = inspection(operation, checkpoint);
      setImmediate(() => session.recordEvidence(unretainedSource));
      return snapshot;
    });
  const operation = "annotate_native_function";
  const summarize = async () => {
    const result = await reply({
      detail: "summary",
      filters: { operation },
      limit: 1,
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return evidenceBundleSummarySchema.parse(
      z.object({ result: z.unknown() }).parse(result.structuredContent).result,
    );
  };
  try {
    const first = await summarize();
    expect(first).toMatchObject({
      total_retained_records: records.length + 1,
      matching_records: records.length,
      direct_links: records.length * 2,
      missing_direct_links: records.length,
      records: [{ evidence_id: canonical(records)[0]!.evidence_id }],
      page: { next_offset: 1 },
    });
    expect(await summarize()).toEqual({
      ...first,
      total_retained_records: records.length + 2,
      missing_direct_links: 0,
    });
    expect(roster.mock.calls.map(([operation]) => operation)).toEqual([
      operation,
      operation,
    ]);
  } finally {
    roster.mockRestore();
  }
});

it("finds saved edits by the refreshed procedure identity across all record selections", async () => {
  const procedure = { address: "CODE:0x40", name: "renamed" };
  const edit = (identity: typeof procedure) =>
    createEvidence(target("a"), GHIDRA, {
      operation: "annotate_native_function",
      parameters: { procedure: "previous_name", name: procedure.name },
      result: {
        annotations: { ...identity, comment: "pending" },
        dossier: {
          procedure,
          native_value_flow: { available: false, reason: "Not recovered" },
        },
      },
      evidenceLinks: [pseudocode.evidence_id],
    });
  const saved = edit(procedure);
  const mismatched = [
    edit({ ...procedure, address: "INTMEM:0x40" }),
    edit({ ...procedure, name: "previous_name" }),
  ];
  const { reply, select } = await connect({
    records: [saved, ...mismatched, annotatedA, pseudocode],
  });
  const filters = {
    procedure_address: procedure.address,
    operation: "annotate_native_function",
  };
  const summary = await reply({ detail: "summary", filters });
  expect(summary.structuredContent).toMatchObject({
    result: {
      matching_records: 1,
      records: [
        {
          evidence_id: saved.evidence_id,
          native_dossier: {
            available: true,
            procedure_address: procedure.address,
            procedure_name: procedure.name,
            value_flow: { status: "unavailable", reason: "Not recovered" },
          },
        },
      ],
    },
  });
  expect((await select({ filters })).selection.records).toEqual([saved]);
  for (const record of [saved, ...mismatched]) {
    const exact = await select({
      filters: { ...filters, evidence_id: record.evidence_id },
    });
    expect(exact.selection.records).toEqual(record === saved ? [saved] : []);
  }
  const missing = await select({
    filters: {
      evidence_id: annotatedA.evidence_id,
      procedure_address: "0x100000430",
    },
  });
  expect(missing.selection.records).toEqual([]);
  for (const record of [...mismatched, annotatedA]) {
    const byId = await select({ filters: { evidence_id: record.evidence_id } });
    expect(byId.selection.records).toEqual([record]);
  }
  const links = await reply({ detail: "links", filters, link_status: "all" });
  expect(links.structuredContent).toMatchObject({
    result: {
      matching_records: 1,
      links: { total: 1, retained: 1, missing: 0 },
    },
  });
});

it("looks up exact record pages without enumerating inspection records", async () => {
  const { select, session } = await connect();
  const bundle = vi.spyOn(session, "evidenceInspectionRecords");
  const roster = vi.spyOn(session, "evidenceInspectionRecordsSteps");
  try {
    const filters = { evidence_id: trace.evidence_id };
    const found = await select({ filters, limit: 1 });
    expect(found.selection).toMatchObject({
      total_retained_records: LEDGER.length,
      matching_records: 1,
      records: [trace],
      missing_evidence_links: [unretainedSource.evidence_id],
      next_offset: null,
    });
    const absent = await select({
      filters: { evidence_id: unretainedSource.evidence_id },
    });
    const mismatch = await select({
      filters: { ...filters, operation: "procedure_pseudo_code" },
    });
    for (const { selection } of [absent, mismatch])
      expect(selection).toMatchObject({
        matching_records: 0,
        records: [],
        next_offset: null,
      });
    const pastEnd = await select({ filters, offset: 1 });
    expect(pastEnd.selection).toMatchObject({
      matching_records: 1,
      records: [],
      missing_evidence_links: [],
      next_offset: null,
    });
    expect(bundle).not.toHaveBeenCalled();
    expect(roster).not.toHaveBeenCalled();
  } finally {
    bundle.mockRestore();
    roster.mockRestore();
  }
});

it.each(["cancel", "write"] as const)(
  "handles %s during a cold unfiltered Evidence roster sort",
  async (action) => {
    const late = unretainedSource;
    const records = canonical(
      Array.from({ length: 520 }, (_, index) =>
        createEvidence(target("a"), GHIDRA, {
          operation: "fixture_observation",
          parameters: { index },
          result: { index },
          evidenceLinks: [late.evidence_id],
        }),
      ),
    );
    const ids = new Set(records.map(({ evidence_id }) => evidence_id));
    const { client, session, reply, select } = await connect({
      records: records.toReversed(),
    });
    const controller = new AbortController();
    let wrote = false;
    const visited = new Set<string>();
    const fixtureId = (value: unknown): string | undefined =>
      typeof value === "object" &&
      value !== null &&
      "evidence_id" in value &&
      typeof value.evidence_id === "string" &&
      ids.has(value.evidence_id)
        ? value.evidence_id
        : undefined;
    const sortArray = Array.prototype.sort;
    const sort = vi.spyOn(Array.prototype, "sort").mockImplementation(function (
      this: unknown[],
      compare,
    ) {
      if (compare === undefined || fixtureId(this[0]) === undefined)
        return sortArray.call(this, compare);
      return sortArray.call(this, (left, right) => {
        if (visited.size === 0)
          setImmediate(() => {
            if (action === "cancel")
              controller.abort(new Error("cancel unfiltered record ordering"));
            else wrote = session.recordEvidence(late).ok;
          });
        for (const value of [left, right]) {
          const id = fixtureId(value);
          if (id !== undefined) visited.add(id);
        }
        return compare(left, right);
      });
    });
    const observed = observeToolCall("get_evidence_bundle", { kind: "none" });

    try {
      if (action === "cancel") {
        const outcome = await reply(
          { detail: "records", limit: 1 },
          controller.signal,
        ).then(
          () => "completed",
          (error: unknown) => error,
        );
        expect.soft(outcome).toMatchObject({
          message: expect.stringContaining("cancel unfiltered record ordering"),
        });
        await observed.settled(
          new Promise<never>(() => undefined),
          "cancelled roster sort",
        );
        expect.soft(visited.size).toBeGreaterThan(0);
        expect.soft(visited.size).toBeLessThan(records.length);
        expect(observed.replies).toEqual([]);
      } else {
        const { selection } = await select({ limit: 1 });
        expect(wrote).toBe(true);
        expect(selection).toMatchObject({
          total_retained_records: records.length,
          matching_records: records.length,
          next_offset: 1,
          records: [records[0]],
          missing_evidence_links: [late.evidence_id],
        });
      }
      sort.mockRestore();
      const expected =
        action === "write" ? canonical([...records, late]) : records;
      const { selection } = await select({ limit: 1 });
      expect(selection).toMatchObject({
        total_retained_records: expected.length,
        matching_records: expected.length,
        next_offset: 1,
        records: [expected[0]],
        missing_evidence_links: action === "write" ? [] : [late.evidence_id],
      });
    } finally {
      controller.abort();
      sort.mockRestore();
      observed.restore();
      await client.close();
    }
  },
);

it("reads only the requested unfiltered record page", async () => {
  const { client, select, session } = await connect();
  const snapshot = session.evidenceInspectionRecords();
  const offset = canonical(LEDGER).findIndex(
    (record) => record.evidence_id === trace.evidence_id,
  );
  const visited: number[] = [];
  const records = new Proxy(snapshot.records, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key))
        visited.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const inspection = vi
    .spyOn(session, "evidenceInspectionRecordsSteps")
    .mockImplementation(function* () {
      yield;
      return { ...snapshot, records };
    });
  const owns = vi
    .spyOn(session, "ownsEvidenceMembership")
    .mockImplementation((roster) => roster === records);
  const hasEvidence = vi.spyOn(session, "hasEvidence");
  try {
    const { selection } = await select({ filters: {}, offset, limit: 1 });
    expect(selection).toMatchObject({
      filters: {},
      total_retained_records: LEDGER.length,
      matching_records: LEDGER.length,
      offset,
      limit: 1,
      next_offset: offset + 1 < LEDGER.length ? offset + 1 : null,
      records: [{ evidence_id: trace.evidence_id }],
      missing_evidence_links: [unretainedSource.evidence_id],
    });
    expect(visited).toEqual([offset]);
    expect(hasEvidence.mock.calls).toHaveLength(2);
    expect(hasEvidence).toHaveBeenCalledWith(pseudocode.evidence_id);
    expect(hasEvidence).toHaveBeenCalledWith(unretainedSource.evidence_id);
    visited.length = 0;
    hasEvidence.mockClear();
    const pastEnd = await select({ offset: Number.MAX_SAFE_INTEGER, limit: 1 });
    expect(pastEnd.selection).toMatchObject({
      matching_records: LEDGER.length,
      records: [],
      next_offset: null,
    });
    expect(visited).toEqual([]);
    expect(hasEvidence).not.toHaveBeenCalled();
  } finally {
    hasEvidence.mockRestore();
    inspection.mockRestore();
    owns.mockRestore();
    await client.close();
  }
});

it("inspects retained pages without constructing an Evidence bundle", async () => {
  const { client, session, reply } = await connect({
    records: [...LEDGER].reverse(),
  });
  const unknown = await client.callTool({
    name: "record_unknown",
    arguments: {
      question: "Which source generated this artifact?",
      domain: "provenance",
      severity: "medium",
      required_authority: "shipped-artifact",
      required_confidence: "observed",
      required_environment: null,
      recommended_probes: [],
      relationships: [],
    },
  });
  expect(unknown.isError).not.toBe(true);
  const canonicalBundle = session.immutableEvidenceBundle();
  expect(canonicalBundle.unknowns).toHaveLength(1);
  const inspect = vi.spyOn(session, "evidenceInspectionRecords");
  try {
    const filters = { evidence_id: trace.evidence_id };
    for (const selection of [
      { filters },
      { filters, offset: 1 },
      { filters: { ...filters, operation: "procedure_pseudo_code" } },
      { filters: { evidence_id: unretainedSource.evidence_id } },
    ]) {
      const options = { detail: "summary" as const, ...selection };
      const expected = await inspectEvidenceBundle(canonicalBundle, options);
      if (!expected.ok) throw expected.error;
      const result = await reply(options);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        result: expected.value,
      });
    }
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
  }
  const snapshot = session.evidenceInspectionRecords();
  expect(snapshot).toBe(session.evidenceInspectionRecords());
  expect(Object.isFrozen(snapshot.records)).toBe(true);
  const immutableBundle = vi.spyOn(session, "immutableEvidenceBundle");
  const snapshotBundle = vi.spyOn(session, "snapshotEvidenceBundle");
  try {
    for (const detail of ["summary", "records", "links"] as const) {
      const options = { detail, offset: 0, limit: 1 };
      const expected = await inspectEvidenceBundle(canonicalBundle, options);
      if (!expected.ok) throw expected.error;
      const result = await reply(options);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        result: expected.value,
      });
    }
    expect(immutableBundle).not.toHaveBeenCalled();
    expect(snapshotBundle).not.toHaveBeenCalled();
    const complete = await reply({ detail: "complete" });
    expect(complete.structuredContent).toMatchObject({
      result: canonicalBundle,
    });
    expect(snapshotBundle).toHaveBeenCalledExactlyOnceWith(
      "get_evidence_bundle",
      expect.any(AbortSignal),
    );
    expect(session.evidenceInspectionRecords()).toBe(snapshot);
    expect(session.recordEvidence(unretainedSource).ok).toBe(true);
    const updated = await reply({
      detail: "summary",
      filters: { evidence_id: trace.evidence_id },
    });
    expect(updated.structuredContent).toMatchObject({
      result: {
        total_retained_records: canonicalBundle.records.length + 1,
        unknown_revisions: 1,
        matching_records: 1,
        direct_links: 2,
        missing_direct_links: 0,
      },
    });
    expect(session.evidenceInspectionRecords()).not.toBe(snapshot);
    const page = await reply({
      detail: "records",
      filters: { evidence_id: unretainedSource.evidence_id },
    });
    expect(page.structuredContent).toMatchObject({
      result: { records: [unretainedSource] },
    });
    expect(immutableBundle).not.toHaveBeenCalled();
    expect(snapshotBundle).toHaveBeenCalledOnce();
  } finally {
    snapshotBundle.mockRestore();
    immutableBundle.mockRestore();
  }
});

it.each(["compact"] as const)(
  "returns selected complete records with retained identities (%s)",
  async (profile) => {
    const { client, select } = await connect({ profile });
    const exact = await select({
      filters: { evidence_id: annotatedA.evidence_id },
    });
    expect(exact.selection).toMatchObject({
      kind: "evidence-record-selection",
      filters: { evidence_id: annotatedA.evidence_id },
      total_retained_records: LEDGER.length,
      matching_records: 1,
      offset: 0,
      limit: EVIDENCE_RECORD_SELECTION_LIMIT,
      next_offset: null,
      missing_evidence_links: [],
    });
    expect(exact.selection.records).toEqual([annotatedA]);
    expect(parseEvidence(exact.selection.records[0]).evidence_id).toBe(
      annotatedA.evidence_id,
    );
    expect(exact.selection.limitations).toEqual([
      expect.stringMatching(
        /historical observations.*not establish current live/u,
      ),
      expect.stringMatching(/not an Evidence bundle.*cannot be imported/u),
    ]);

    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "get_evidence_bundle")!;
    const ajv = schemaValidation.assertions;
    expect(ajv.validateSchema(tool.inputSchema)).toBe(true);
    expect(
      ajv.validate(tool.inputSchema, {
        detail: "records",
        filters: { operation: "trace_feature" },
        offset: 0,
        limit: 1,
      }),
    ).toBe(true);
    const annotations = canonical([annotatedA, annotatedB]);
    const first = await select({
      filters: { operation: "annotate_native_function" },
      limit: 1,
    });
    expect(first.selection).toMatchObject({
      matching_records: 2,
      next_offset: 1,
      records: [annotations[0]],
    });
    const second = await select({
      filters: { operation: "annotate_native_function" },
      offset: 1,
      limit: 1,
    });
    expect(second.selection).toMatchObject({
      next_offset: null,
      records: [annotations[1]],
    });
    expect(
      (await select({ filters: { target_sha256: "a".repeat(64) } })).selection
        .records,
    ).toEqual(canonical([annotatedA, pseudocode, trace]));
    expect(
      (await select({ filters: { operation: "absent" } })).selection,
    ).toMatchObject({ matching_records: 0, records: [], next_offset: null });
    expect((await select({ offset: LEDGER.length })).selection).toMatchObject({
      matching_records: LEDGER.length,
      records: [],
    });
  },
);

it("reports only the selected records' unretained direct links", async () => {
  const { session, select } = await connect();
  const selected = await select({
    filters: { evidence_id: trace.evidence_id },
  });
  expect(selected.selection.records).toEqual([trace]);
  expect(selected.selection.missing_evidence_links).toEqual([
    unretainedSource.evidence_id,
  ]);
  expect(
    (await select({ filters: { operation: "annotate_native_function" } }))
      .selection.missing_evidence_links,
  ).toEqual([]);
  expect(session.recordEvidence(unretainedSource).ok).toBe(true);
  expect(
    (await select({ filters: { evidence_id: trace.evidence_id } })).selection,
  ).toMatchObject({ records: [trace], missing_evidence_links: [] });
});

it("selects the same records after importing an exported bundle", async () => {
  const exporter = await connect();
  const root = await createTestTempDirectory("rea-record-selection-");
  const path = join(root, "evidence.json");
  await writeFile(
    path,
    JSON.stringify(exporter.session.exportEvidenceBundle()),
  );
  const importer = await connect({ records: [] });
  const imported = await importer.client.callTool({
    name: "import_evidence_bundle",
    arguments: { path },
  });
  expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
  expect(
    (
      await importer.select({
        filters: { evidence_id: annotatedB.evidence_id },
      })
    ).selection.records,
  ).toEqual([annotatedB]);
});

it("keeps canonical bundle delivery distinct from record and metadata pages", async () => {
  const { reply } = await connect();
  for (const [args, path] of [
    [
      { detail: "complete", filters: { operation: "trace_feature" } },
      "filters",
    ],
    [{ detail: "complete", limit: 1 }, "limit"],
    [{ detail: "complete", offset: 0 }, "offset"],
    [{ limit: 1 }, "limit"],
  ] as const)
    expect(parseMcpToolError(await reply(args))).toMatchObject({
      error: {
        code: "invalid_request",
        details: { issues: [expect.objectContaining({ path: [path] })] },
      },
    });
  expect(
    parseMcpToolError(await reply({ detail: "records", limit: 0 })),
  ).toMatchObject({ error: { code: "invalid_request" } });
  expect(
    parseMcpToolError(await reply({ detail: "summary", limit: 0 })),
  ).toMatchObject({ error: { code: "invalid_request" } });
  const summary = await reply({
    detail: "summary",
    filters: { evidence_id: trace.evidence_id },
  });
  expect(summary.structuredContent).toMatchObject({
    result: { kind: "evidence-bundle-summary", matching_records: 1 },
  });
});

it("guides an oversized record page toward a smaller selection", async () => {
  const large = createEvidence(target("c"), GHIDRA, {
    operation: "procedure_pseudo_code",
    parameters: { procedure: "0x1000" },
    result: "x".repeat(32 * 1024),
  });
  const { reply, select } = await connect({
    maximumResponseBytes: 16 * 1024,
    records: [...LEDGER, large],
  });
  const failed = parseMcpToolError(await reply({ detail: "records" })).error;
  expect(failed.code).toBe("resource_constraint");
  expect(failed.remediation?.action).toContain(MCP_TRANSPORT_EVIDENCE_RECORDS);
  const limits = z
    .object({
      details: z.object({
        reported_limits: z.object({
          result_budget_bytes: z.number(),
          response_bytes_at_least: z.number(),
        }),
      }),
    })
    .parse(failed).details.reported_limits;
  expect(limits.response_bytes_at_least).toBeGreaterThan(
    limits.result_budget_bytes,
  );
  expect(
    (await select({ filters: { evidence_id: annotatedA.evidence_id } }))
      .selection.records,
  ).toEqual([annotatedA]);
});

it("pages metadata discovery when complete records and the full summary exceed the response budget", async () => {
  const records = Array.from({ length: 96 }, (_, index) =>
    createEvidence(target("c"), GHIDRA, {
      operation: "procedure_pseudo_code",
      parameters: { procedure: `0x${(0x1000 + index).toString(16)}` },
      result: "x".repeat(32 * 1024),
    }),
  );
  const { reply, session } = await connect({
    maximumResponseBytes: 16 * 1024,
    records,
  });
  const overflow = parseMcpToolError(await reply({ detail: "summary" })).error;
  expect(overflow.code).toBe("resource_constraint");
  expect(overflow.remediation?.action).toContain(
    MCP_TRANSPORT_EVIDENCE_SUMMARY,
  );
  expect(
    parseMcpToolError(await reply({ detail: "records", limit: 1 })).error.code,
  ).toBe("resource_constraint");

  const discovered: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const response = await reply({ detail: "summary", offset, limit: 7 });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(16 * 1024);
    const summary = z
      .object({ result: evidenceBundleSummarySchema })
      .parse(response.structuredContent).result;
    expect(summary).toMatchObject({
      total_retained_records: records.length,
      matching_records: records.length,
      page: {
        offset,
        limit: 7,
        next_offset: offset + 7 < records.length ? offset + 7 : null,
      },
    });
    expect(summary.records.length).toBeLessThanOrEqual(7);
    for (const record of summary.records) {
      expect(record).not.toHaveProperty("normalized_result");
      expect(record).not.toHaveProperty("raw_result");
      discovered.push(record.evidence_id);
    }
    offset = summary.page?.next_offset ?? null;
  }
  expect(discovered).toEqual(
    canonical(records).map(({ evidence_id }) => evidence_id),
  );
  expect(session.exportEvidenceBundle().records).toEqual(canonical(records));
});

it.each(["compact"] as const)(
  "pages filtered metadata without changing summary totals or the unpaged result (%s)",
  async (profile) => {
    const selectedProfile = createAnalysisProfile(GHIDRA, { mode: "selected" });
    const otherProfile = createAnalysisProfile(GHIDRA, { mode: "other" });
    const native = (
      letter: string,
      analysisProfile: ReturnType<typeof createAnalysisProfile>,
      procedure: string,
      evidenceLinks: readonly string[] = [],
    ) =>
      createEvidence(target(letter), GHIDRA, {
        operation: "analyze_function",
        parameters: { procedure },
        result: { procedure: { address: procedure, name: "entry" } },
        analysisProfile,
        evidenceLinks,
      });
    const first = native("a", selectedProfile, "0x1000", [
      pseudocode.evidence_id,
      unretainedSource.evidence_id,
      unretainedSource.evidence_id,
    ]);
    const second = native("a", selectedProfile, "0x1000");
    const third = native("a", otherProfile, "0x2000");
    const fourth = native("b", selectedProfile, "0x1000");
    const records = [third, fourth, pseudocode, second, first, trace];
    const { client, reply } = await connect({ profile, records });
    const { tools } = await client.listTools();
    const advertised = tools.find(
      ({ name }) => name === "get_evidence_bundle",
    )!;
    const validation = schemaValidation.assertions;
    const summary = async (options: Record<string, unknown> = {}) => {
      const args = { detail: "summary", ...options };
      expect(validation.validate(advertised.inputSchema, args)).toBe(true);
      const response = await reply(args);
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      expect(
        validation.validate(
          advertised.outputSchema!,
          response.structuredContent,
        ),
        JSON.stringify(validation.errors),
      ).toBe(true);
      return z
        .object({ result: evidenceBundleSummarySchema })
        .parse(response.structuredContent).result;
    };
    const filters = {
      operation: "analyze_function",
      target_sha256: target("a").sha256,
      analysis_profile_digest: selectedProfile.digest,
      procedure_address: "0x1000",
    };
    const cases: readonly (readonly [
      EvidenceRecordFilters,
      readonly Record_[],
    ])[] = [
      [{ evidence_id: first.evidence_id }, [first]],
      [{ operation: "analyze_function" }, [first, second, third, fourth]],
      [
        { target_sha256: target("a").sha256 },
        [first, second, third, pseudocode, trace],
      ],
      [
        { analysis_profile_digest: selectedProfile.digest },
        [first, second, fourth],
      ],
      [{ procedure_address: "0x1000" }, [first, second, fourth]],
      [filters, [first, second]],
      [{ operation: "absent" }, []],
    ];
    for (const [selectedFilters, matching] of cases) {
      const complete = await summary({ filters: selectedFilters });
      expect(complete).not.toHaveProperty("page");
      expect(complete.records.map(({ evidence_id }) => evidence_id)).toEqual(
        canonical(matching).map(({ evidence_id }) => evidence_id),
      );
      const paged = await summary({ filters: selectedFilters, limit: 1 });
      expect(paged).toEqual({
        ...complete,
        records: complete.records.slice(0, 1),
        page: {
          offset: 0,
          limit: 1,
          next_offset: matching.length > 1 ? 1 : null,
        },
      });
    }
    const complete = await summary({ filters });
    expect(complete).toMatchObject({
      total_retained_records: records.length,
      matching_records: 2,
      direct_links: 2,
      missing_direct_links: 1,
    });
    for (const offset of [1, 2, Number.MAX_SAFE_INTEGER])
      expect(await summary({ filters, offset, limit: 1 })).toEqual({
        ...complete,
        records: complete.records.slice(offset, offset + 1),
        page: { offset, limit: 1, next_offset: null },
      });
    expect(await summary({ filters, offset: 0 })).toEqual({
      ...complete,
      page: {
        offset: 0,
        limit: EVIDENCE_SUMMARY_SELECTION_LIMIT,
        next_offset: null,
      },
    });
    expect(await summary({ filters })).toEqual(complete);
  },
);

it("keeps export recovery when a single metadata row exceeds the response budget", async () => {
  const large = createEvidence(target("c"), GHIDRA, {
    operation: "analyze_function",
    parameters: {},
    result: { procedure: { address: "0x1000", name: "x".repeat(32 * 1024) } },
  });
  const { reply, session } = await connect({
    maximumResponseBytes: 16 * 1024,
    records: [large],
  });
  const overflow = parseMcpToolError(
    await reply({ detail: "summary", limit: 1 }),
  ).error;
  expect(overflow.code).toBe("resource_constraint");
  expect(overflow.remediation?.action).toContain(
    MCP_TRANSPORT_EVIDENCE_SUMMARY,
  );
  expect(overflow.remediation?.action).toContain("export_evidence_bundle");
  expect(session.exportEvidenceBundle().records).toEqual([large]);
});
