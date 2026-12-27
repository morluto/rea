import {
  fileIdentity,
  fileSubjectDisplay,
} from "../../fixtures/evidenceSubject.js";
import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { FUNCTION_COMPARISON_EXAMPLE } from "../../../src/contracts/functionComparisonExample.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { MCP_TRANSPORT_EVIDENCE_LINKS } from "../../../src/domain/analysisErrorPresentation.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { sortByStringKey } from "../../../src/domain/canonicalOrdering.js";
import {
  compactEvidenceBundleSummarySchema,
  compactEvidenceLinkInspectionSchema,
  compactEvidenceRecordSelectionSchema,
} from "../../../src/domain/compactEvidencePage.js";
import { inspectEvidenceBundle } from "../../../src/application/investigation/InspectEvidenceBundle.js";
import { buildCallPathEvidence } from "../../../src/application/investigation/InvestigationWorkflows.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import {
  EVIDENCE_LINK_INSPECTION_LIMIT,
  evidenceBundleSummarySchema,
  evidenceLinkInspectionSchema,
  evidenceRecordSelectionSchema,
} from "../../../src/domain/evidenceRecordSummary.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  createDeferred,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { structuredEvidence } from "../../support/mcp/toolResult.js";
import { waitFor } from "../../support/testWait.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const GHIDRA = { id: "ghidra", name: "Ghidra", version: "12.1.4" };
const TARGET = {
  path: "/fixtures/a.macho",
  format: "mach-o" as const,
  sha256: "a".repeat(64),
};
const record = (operation: string, evidenceLinks: readonly string[] = []) =>
  createEvidence(TARGET, GHIDRA, {
    operation,
    parameters: {},
    result: { operation },
    evidenceLinks,
  });

const source = record("xrefs");
const leaf = record("procedure_address");
const middle = record("trace_feature", [source.evidence_id]);
const top = record("analyze_function_summary", [
  middle.evidence_id,
  leaf.evidence_id,
]);
const unrelated = record("list_names");
const PARTIAL = [top, middle, leaf, unrelated];

const expectedMissingSourceRows = () => [
  {
    evidence_id: middle.evidence_id,
    linked_evidence_id: source.evidence_id,
    status: "missing",
  },
];

const connect = async (
  options: {
    readonly profile?: "off" | "compact";
    readonly records?: readonly ReturnType<typeof record>[];
    readonly maximumResponseBytes?: number;
  } = {},
) => {
  const session = createTestBinarySession(() => {
    throw new Error("Link inspection must not open a provider");
  });
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "evidence-link-inspection", version: "1" },
    schemaValidator: schemaValidation,
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
        REA_MCP_OUTPUT_SCHEMA_PROFILE: options.profile ?? "compact",
      },
      ...(options.maximumResponseBytes === undefined
        ? {}
        : { delivery: createToolResultDelivery(options.maximumResponseBytes) }),
    },
  });
  for (const retained of options.records ?? PARTIAL)
    expect(session.recordEvidence(retained).ok).toBe(true);
  const { tools } = await client.listTools();
  const advertised = tools.find(({ name }) => name === "get_evidence_bundle");
  if (advertised === undefined)
    throw new Error("get_evidence_bundle advertises no output schema");
  const reply = (args: Record<string, unknown>, signal?: AbortSignal) =>
    client.callTool(
      { name: "get_evidence_bundle", arguments: args },
      {
        toolDefinition: withCanonicalOutputSchema(advertised),
        ...(signal === undefined ? {} : { signal }),
      },
    );
  const inputSchema: Record<string, unknown> = advertised.inputSchema;
  const outputSchema: Record<string, unknown> = canonicalOutputSchema(
    advertised.name,
  );
  const validation = schemaValidation.assertions;
  expect(validation.validateSchema(inputSchema)).toBe(true);
  expect(validation.validateSchema(outputSchema)).toBe(true);
  if (advertised.outputSchema !== undefined)
    expect(validation.validateSchema(advertised.outputSchema)).toBe(true);
  expect(
    validation.validate(inputSchema, {
      detail: "links",
      linked_evidence_id: "not-an-evidence-id",
    }),
  ).toBe(false);
  const resultOf = async (args: Record<string, unknown>) => {
    expect(
      validation.validate(inputSchema, args),
      JSON.stringify(validation.errors),
    ).toBe(true);
    const result = await reply(args);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    if (advertised.outputSchema !== undefined)
      expect(
        validation.validate(advertised.outputSchema, result.structuredContent),
        JSON.stringify(validation.errors),
      ).toBe(true);
    return z.object({ result: z.unknown() }).parse(result.structuredContent)
      .result;
  };
  const links = async (args: Record<string, unknown> = {}) =>
    evidenceLinkInspectionSchema.parse(
      await resultOf({ detail: "links", ...args }),
    );
  const summary = async (args: Record<string, unknown> = {}) =>
    evidenceBundleSummarySchema.parse(
      await resultOf({ detail: "summary", ...args }),
    );
  return { client, session, reply, resultOf, links, summary };
};

const exactly = (record_: { readonly evidence_id: string }) => ({
  filters: { evidence_id: record_.evidence_id },
});

const retainedChain = () => {
  const records = [record("link-closure-leaf")];
  for (let index = 1; index < 768; index += 1)
    records.push(
      record(`link-closure-${index}`, [records.at(-1)!.evidence_id]),
    );
  return records;
};

it("stops a retained link closure on SDK cancellation and serves the same page on retry", async () => {
  const records = retainedChain();
  const { client, session, reply, links } = await connect({ records });
  const args = {
    ...exactly(records.at(-1)!),
    traversal: "retained-closure",
    link_status: "all",
    limit: 1,
  };
  const expected = await links(args);
  expect(expected).toMatchObject({
    examined_records: records.length,
    links: {
      total: records.length - 1,
      retained: records.length - 1,
      missing: 0,
    },
    next_offset: 1,
  });

  const controller = new AbortController();
  const lookup = session.evidenceForAnalysis.bind(session);
  const leafRecord = records[0]!;
  const firstLink = records.at(-2)!.evidence_id;
  const follow = vi
    .spyOn(session, "evidenceForAnalysis")
    .mockImplementation((id) => {
      if (id === firstLink && !controller.signal.aborted)
        setImmediate(() =>
          controller.abort(new Error("cancelled link closure")),
        );
      return lookup(id);
    });
  const readLeafLinks = vi.fn(() => leafRecord.evidence_links);
  const trackedLeaf = {
    ...leafRecord,
    get evidence_links() {
      return readLeafLinks();
    },
  };
  const inspection = session.evidenceInspectionRecords.bind(session);
  const roster = vi
    .spyOn(session, "evidenceInspectionRecords")
    .mockImplementation((operation) => {
      const snapshot = inspection(operation);
      return {
        ...snapshot,
        records: snapshot.records.map((record) =>
          record.evidence_id === leafRecord.evidence_id ? trackedLeaf : record,
        ),
      };
    });
  const delivery = vi.spyOn(
    ToolResultDelivery.prototype,
    "toPartialErrorToolResult",
  );
  try {
    const outcome = await reply(
      { detail: "links", ...args },
      controller.signal,
    ).then(
      () => "completed",
      (error: unknown) => error,
    );
    await client.ping();
    expect(follow).not.toHaveBeenCalledWith(leafRecord.evidence_id);
    expect(outcome).toMatchObject({
      message: expect.stringContaining("cancelled link closure"),
    });
    await waitFor(() =>
      expect(delivery.mock.calls[0]?.[0]).toBeInstanceOf(
        AnalysisCancelledError,
      ),
    );
    expect(readLeafLinks).not.toHaveBeenCalled();
    expect(await links(args)).toEqual(expected);
    expect(readLeafLinks).toHaveBeenCalled();
  } finally {
    delivery.mockRestore();
    roster.mockRestore();
    follow.mockRestore();
  }
});

it("stops a direct link inspection on SDK cancellation and serves the same page on retry", async () => {
  const records = retainedChain();
  const { client, session, reply, links } = await connect({ records });
  const args = { link_status: "all", limit: 1 };
  const expected = await links(args);
  expect(expected).toMatchObject({
    traversal: "direct",
    examined_records: records.length,
    links: {
      total: records.length - 1,
      retained: records.length - 1,
      missing: 0,
    },
    next_offset: 1,
  });

  const controller = new AbortController();
  const inspection = session.evidenceInspectionRecords.bind(session);
  const ordered = inspection().records;
  const first = ordered[0]!;
  const last = ordered.at(-1)!;
  const readFirstLinks = vi.fn(() => {
    if (!controller.signal.aborted)
      setImmediate(() => controller.abort(new Error("cancelled direct links")));
    return first.evidence_links;
  });
  const readLastLinks = vi.fn(() => last.evidence_links);
  const trackedLinks = new Map([
    [first.evidence_id, readFirstLinks],
    [last.evidence_id, readLastLinks],
  ]);
  const roster = vi
    .spyOn(session, "evidenceInspectionRecords")
    .mockImplementation((operation) => {
      const snapshot = inspection(operation);
      return {
        ...snapshot,
        records: snapshot.records.map((record) => {
          const readLinks = trackedLinks.get(record.evidence_id);
          return readLinks === undefined
            ? record
            : {
                ...record,
                get evidence_links() {
                  return readLinks();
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
    const outcome = await reply(
      { detail: "links", ...args },
      controller.signal,
    ).then(
      () => "completed",
      (error: unknown) => error,
    );
    await client.ping();
    expect(readFirstLinks).toHaveBeenCalledOnce();
    expect(readLastLinks).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      message: expect.stringContaining("cancelled direct links"),
    });
    await waitFor(() =>
      expect(delivery.mock.calls[0]?.[0]).toBeInstanceOf(
        AnalysisCancelledError,
      ),
    );
    expect(await links(args)).toEqual(expected);
    expect(readLastLinks).toHaveBeenCalledOnce();
  } finally {
    delivery.mockRestore();
    roster.mockRestore();
  }
});

it.each(["links", "summary"] as const)(
  "cancels inspecting one record's direct links before scanning them all for %s",
  async (detail) => {
    const ids = Array.from(
      { length: 768 },
      (_, index) => `ev_${index.toString(16).padStart(64, "0")}`,
    );
    const first = ids[0]!;
    const root = record("many-direct-links", [
      leaf.evidence_id,
      ...ids.toReversed(),
      first,
    ]);
    const { client, session, reply, links, summary } = await connect({
      records: [root, leaf],
    });
    const retainedBefore = session.recordsForAnalysis();
    const selection = { ...exactly(root), limit: 1 };
    const args =
      detail === "links" ? { ...selection, link_status: "all" } : selection;
    const controller = new AbortController();
    const tracked = [...root.evidence_links];
    const visited = vi.fn();
    const readLinks = tracked.values.bind(tracked);
    Object.defineProperty(tracked, Symbol.iterator, {
      value: function* () {
        for (const link of readLinks()) {
          visited(link);
          if (link === leaf.evidence_id)
            setImmediate(() =>
              controller.abort(new Error("cancel direct link inspection")),
            );
          yield link;
        }
      },
    });
    const lookup = session.evidenceForAnalysis.bind(session);
    const pointLookup = vi
      .spyOn(session, "evidenceForAnalysis")
      .mockImplementation((id) =>
        id === root.evidence_id
          ? { ...root, evidence_links: tracked }
          : lookup(id),
      );
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    try {
      await expect(
        reply({ detail, ...args }, controller.signal),
      ).rejects.toThrow("cancel direct link inspection");
      await client.ping();
      await waitFor(() =>
        expect(delivery.mock.calls[0]?.[0]).toBeInstanceOf(
          AnalysisCancelledError,
        ),
      );
      expect(visited.mock.calls.length).toBeLessThan(tracked.length);
      expect(session.recordsForAnalysis()).toEqual(retainedBefore);
      expect(visited).toHaveBeenCalledWith(leaf.evidence_id);
      expect(lookup(root.evidence_id)?.evidence_links).toEqual(
        root.evidence_links,
      );
      pointLookup.mockRestore();
      if (detail === "summary") {
        expect(await summary(selection)).toMatchObject({
          matching_records: 1,
          direct_links: 769,
          missing_direct_links: 768,
          records: [{ evidence_id: root.evidence_id }],
        });
        return;
      }
      expect(await links(args)).toMatchObject({
        examined_records: 1,
        links: { total: 769, retained: 1, missing: 768 },
        matching_links: 769,
        next_offset: 1,
        rows: [
          {
            evidence_id: root.evidence_id,
            linked_evidence_id: first,
            status: "missing",
          },
        ],
      });
    } finally {
      controller.abort();
      pointLookup.mockRestore();
      delivery.mockRestore();
    }
  },
);

it("keeps an exact direct page stable across checkpoints without listing the session", async () => {
  const targets = sortByStringKey(retainedChain(), "evidence_id");
  const late = targets.at(-1)!;
  const root = record(
    "many-links",
    targets.map((target) => target.evidence_id),
  );
  const { session, links } = await connect({ records: [root, unrelated] });
  const roster = vi.spyOn(session, "evidenceInspectionRecords");
  const args = { ...exactly(root), link_status: "retained", limit: 1 };
  const pending = createDeferred<ReturnType<typeof session.recordEvidence>>();
  const lookup = session.evidenceForAnalysis.bind(session);
  const pointLookup = vi
    .spyOn(session, "evidenceForAnalysis")
    .mockImplementationOnce((id) => {
      setImmediate(() =>
        setImmediate(() => pending.resolve(session.recordEvidence(late))),
      );
      return lookup(id);
    });
  try {
    const page = links(args);
    await expect(
      Promise.race([
        page.then(() => "inspection"),
        pending.promise.then(() => "recorded"),
      ]),
    ).resolves.toBe("recorded");
    expect(await pending.promise).toMatchObject({ ok: true });
    expect(await page).toMatchObject({
      total_retained_records: 2,
      examined_records: 1,
      links: { total: targets.length, retained: 0, missing: targets.length },
      rows: [],
    });
    expect(await links(args)).toMatchObject({
      total_retained_records: 3,
      examined_records: 1,
      links: {
        total: targets.length,
        retained: 1,
        missing: targets.length - 1,
      },
      rows: [{ linked_evidence_id: late.evidence_id, status: "retained" }],
    });
    expect(roster).not.toHaveBeenCalled();
  } finally {
    pointLookup.mockRestore();
    roster.mockRestore();
  }
});

it("reads a consistent retained link closure while another request adds Evidence", async () => {
  const [late, ...records] = retainedChain();
  const { session, links } = await connect({ records });
  const args = {
    ...exactly(records.at(-1)!),
    traversal: "retained-closure",
    limit: 1,
  };
  const pending = createDeferred<ReturnType<typeof session.recordEvidence>>();
  const lookup = session.evidenceForAnalysis.bind(session);
  const firstLink = records.at(-2)!.evidence_id;
  const follow = vi
    .spyOn(session, "evidenceForAnalysis")
    .mockImplementation((id) => {
      if (id === firstLink)
        setImmediate(() => pending.resolve(session.recordEvidence(late!)));
      return lookup(id);
    });
  try {
    const inFlight = links(args);
    await expect(
      Promise.race([
        inFlight.then(() => "inspection"),
        pending.promise.then(() => "recorded"),
      ]),
    ).resolves.toBe("recorded");
    expect(await pending.promise).toMatchObject({ ok: true });
    expect(await inFlight).toMatchObject({
      total_retained_records: records.length,
      examined_records: records.length,
      links: { missing: 1 },
      retained_closure: "incomplete",
      rows: [{ linked_evidence_id: late!.evidence_id, status: "missing" }],
    });
  } finally {
    follow.mockRestore();
  }
  expect(await links(args)).toMatchObject({
    total_retained_records: records.length + 1,
    examined_records: records.length + 1,
    links: { missing: 0 },
    retained_closure: "complete",
    rows: [],
  });
});

it.each(["compact"] as const)(
  "reads direct membership against the whole session, not the selection (%s)",
  async (profile) => {
    const { links, summary } = await connect({ profile });

    const selected = await links(exactly(top));
    expect(selected).toEqual({
      kind: "evidence-link-inspection",
      filters: exactly(top).filters,
      traversal: "direct",
      link_status: "missing",
      total_retained_records: 4,
      matching_records: 1,
      examined_records: 1,
      links: { total: 2, retained: 2, missing: 0 },
      retained_closure: null,
      offset: 0,
      limit: EVIDENCE_LINK_INSPECTION_LIMIT,
      matching_links: 0,
      next_offset: null,
      rows: [],
      limitations: [
        expect.stringMatching(/missing means absent here.*analysis coverage/u),
      ],
    });

    const missing = await links(exactly(middle));
    expect(missing.links).toEqual({ total: 1, retained: 0, missing: 1 });
    expect(missing.rows).toEqual(expectedMissingSourceRows());
    expect(JSON.stringify(missing)).not.toContain("trace_feature");

    expect(await summary()).toMatchObject({
      matching_records: 4,
      direct_links: 3,
      missing_direct_links: 1,
    });
    expect(await summary(exactly(top))).toMatchObject({
      matching_records: 1,
      direct_links: 2,
      missing_direct_links: 0,
    });
  },
);

it("reads exact direct links from the current ledger without a snapshot", async () => {
  const { links, session } = await connect();
  const inspect = vi.spyOn(session, "evidenceInspectionRecords");
  try {
    expect(await links(exactly(source))).toMatchObject({
      total_retained_records: 4,
      matching_records: 0,
      examined_records: 0,
      rows: [],
    });
    expect((await links(exactly(middle))).rows).toEqual(
      expectedMissingSourceRows(),
    );
    expect(session.recordEvidence(source).ok).toBe(true);
    expect(await links(exactly(middle))).toMatchObject({
      total_retained_records: 5,
      matching_records: 1,
      examined_records: 1,
      links: { total: 1, retained: 1, missing: 0 },
      rows: [],
    });
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    inspect.mockRestore();
  }
});

it("follows only targets outside the listed roots in an unfiltered closure", async () => {
  const { client, session, links } = await connect();
  const membership = vi.spyOn(session, "hasEvidence");
  const follow = vi.spyOn(session, "evidenceForAnalysis");
  const roster = vi.spyOn(session, "evidenceInspectionRecords");
  const walk = { traversal: "retained-closure", link_status: "all" };
  try {
    expect(await links(walk)).toMatchObject({
      matching_records: PARTIAL.length,
      examined_records: PARTIAL.length,
      links: { total: 3, retained: 2, missing: 1 },
      retained_closure: "incomplete",
    });
    expect(membership).toHaveBeenCalledWith(source.evidence_id);
    expect(membership).toHaveBeenCalledWith(middle.evidence_id);
    expect(follow.mock.calls).toEqual([[source.evidence_id]]);

    expect(session.recordEvidence(source).ok).toBe(true);
    const full = session.evidenceInspectionRecords();
    roster.mockReturnValueOnce({ ...full, records: [top] });
    follow.mockClear();
    expect(await links(walk)).toMatchObject({
      matching_records: 1,
      examined_records: 4,
      retained_closure: "complete",
    });
    expect(follow.mock.calls.map(([id]) => id).sort()).toEqual(
      [middle.evidence_id, leaf.evidence_id, source.evidence_id].sort(),
    );
  } finally {
    roster.mockRestore();
    follow.mockRestore();
    membership.mockRestore();
    await client.close();
  }
});

it("follows retained links only when asked and leaves the rest unknown", async () => {
  const { links } = await connect();
  const walk = { traversal: "retained-closure" };

  const closure = await links({ ...exactly(top), ...walk });
  expect(closure).toMatchObject({
    traversal: "retained-closure",
    matching_records: 1,
    examined_records: 3,
    links: { total: 3, retained: 2, missing: 1 },
    retained_closure: "incomplete",
    rows: expectedMissingSourceRows(),
  });

  expect(await links({ ...exactly(leaf), ...walk })).toMatchObject({
    examined_records: 1,
    links: { total: 0, retained: 0, missing: 0 },
    retained_closure: "complete",
  });

  expect(
    await links({ filters: { operation: "absent_operation" }, ...walk }),
  ).toMatchObject({
    matching_records: 0,
    examined_records: 0,
    links: { total: 0 },
    retained_closure: null,
    rows: [],
  });
});

it("pages a single-root closure through the ledger lookup", async () => {
  const records = [
    unrelated,
    leaf,
    top,
    middle,
    ...Array.from({ length: 8 }, (_, index) =>
      record("unrelated_" + String(index)),
    ),
  ];
  const { links, session } = await connect({ records });
  const walk = { traversal: "retained-closure", link_status: "all" };
  const broad = await links({ ...walk, filters: { operation: top.operation } });
  expect(broad.rows).toHaveLength(3);
  const orderedScan = vi.spyOn(session, "evidenceInspectionRecords");
  try {
    for (const [offset, row] of broad.rows.entries()) {
      expect(
        await links({ ...walk, ...exactly(top), offset, limit: 1 }),
      ).toEqual({
        ...broad,
        filters: exactly(top).filters,
        offset,
        limit: 1,
        next_offset: offset + 1 < broad.rows.length ? offset + 1 : null,
        rows: [row],
      });
    }
    expect(session.recordEvidence(source).ok).toBe(true);
    expect(await links({ ...walk, ...exactly(top) })).toMatchObject({
      total_retained_records: records.length + 1,
      matching_records: 1,
      examined_records: 4,
      retained_closure: "complete",
      links: { total: 3, retained: 3, missing: 0 },
    });
    expect(orderedScan).not.toHaveBeenCalled();
  } finally {
    orderedScan.mockRestore();
  }
});

it("pages reconvergent closures from overlapping roots without hiding a missing leaf", async () => {
  const missing = record("find_strings");
  const shared = record("get_project_health", [missing.evidence_id]);
  const left = record("trace_feature", [shared.evidence_id]);
  const right = record("procedure_address", [shared.evidence_id]);
  const first = record("analyze_function_summary", [
    left.evidence_id,
    right.evidence_id,
    shared.evidence_id,
  ]);
  const second = record("analyze_function_summary", [
    first.evidence_id,
    right.evidence_id,
    shared.evidence_id,
  ]);
  const { links } = await connect({
    records: [second, shared, unrelated, left, first, right],
  });
  const expected = [
    [first, left],
    [first, right],
    [first, shared],
    [second, first],
    [second, right],
    [second, shared],
    [left, shared],
    [right, shared],
    [shared, missing],
  ] as const;
  const rows = expected
    .map(([from, to]) => ({
      evidence_id: from.evidence_id,
      linked_evidence_id: to.evidence_id,
      status: to === missing ? ("missing" as const) : ("retained" as const),
    }))
    .sort((a, b) => {
      const leftKey = `${a.evidence_id}>${a.linked_evidence_id}`;
      const rightKey = `${b.evidence_id}>${b.linked_evidence_id}`;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  const selection = {
    filters: { operation: "analyze_function_summary" },
    traversal: "retained-closure",
    link_status: "all",
  } as const;
  for (const offset of [0, 2, 4, 6, 8]) {
    expect(await links({ ...selection, offset, limit: 2 })).toMatchObject({
      total_retained_records: 6,
      matching_records: 2,
      examined_records: 5,
      links: { total: 9, retained: 8, missing: 1 },
      retained_closure: "incomplete",
      matching_links: 9,
      next_offset: offset < 8 ? offset + 2 : null,
      rows: rows.slice(offset, offset + 2),
    });
  }
  expect(
    await links({
      ...selection,
      linked_evidence_id: shared.evidence_id,
      link_status: "retained",
    }),
  ).toMatchObject({
    links: { total: 4, retained: 4, missing: 0 },
    retained_closure: "incomplete",
    matching_links: 4,
    rows: rows.filter((row) => row.linked_evidence_id === shared.evidence_id),
  });
});

it("stops while grouping repeated metadata in an unpaged summary and retries the same records", async () => {
  const provider = { ...GHIDRA, name: "入口".repeat(8192) };
  const records = [1, 2].map((index) =>
    createEvidence(TARGET, provider, {
      operation: "analyze_function",
      parameters: { index },
      result: { index },
    }),
  );
  const bundle = createEvidenceBundle(records);
  const options = { detail: "summary", compact: true } as const;
  const controller = new AbortController();
  setImmediate(() => controller.abort(new Error("cancelled grouping")));
  const cancelled = await inspectEvidenceBundle(
    bundle,
    options,
    controller.signal,
  );
  expect(cancelled).toMatchObject({
    ok: false,
    error: expect.any(AnalysisCancelledError),
  });
  const retry = await inspectEvidenceBundle(
    bundle,
    options,
    new AbortController().signal,
  );
  if (!retry.ok) throw retry.error;
  const page = compactEvidenceBundleSummarySchema.parse(retry.value);
  expect(page.groups.map((group) => group.provider)).toEqual([provider]);
  expect(page.records).toEqual(
    bundle.records.map(({ evidence_id }) => ({ evidence_id, group: 0 })),
  );
});

it("round-trips compact summary and link pages without changing retained evidence", async () => {
  const filters = { operation: "analyze_function" };
  const records = Array.from({ length: 12 }, (_, index) =>
    createEvidence(TARGET, GHIDRA, {
      ...filters,
      parameters: { index },
      result: {
        procedure: { address: "0x40", name: index % 2 ? "入口" : null },
      },
      evidenceLinks: [leaf.evidence_id, source.evidence_id],
    }),
  );
  const { resultOf, links, summary } = await connect({
    records: [leaf, ...records],
  });
  const before = await resultOf({ detail: "complete" });
  for (const [detail, field, read] of [
    ["summary", "records", summary],
    ["links", "rows", links],
  ] as const) {
    const args = {
      filters,
      offset: 1,
      limit: 10,
      ...(detail === "links" ? { link_status: "all" } : {}),
    };
    const original = await read(args);
    const compact = await resultOf({ detail, ...args, compact: true });
    const parsed =
      detail === "summary"
        ? compactEvidenceBundleSummarySchema.parse(compact)
        : compactEvidenceLinkInspectionSchema.parse(compact);
    const refs = "records" in parsed ? parsed.records : parsed.rows;
    const { groups, ...page } = parsed;
    expect(groups).toHaveLength(2);
    expect({
      ...page,
      kind: original.kind,
      [field]: refs.map(({ evidence_id, group }) => ({
        evidence_id,
        ...groups[group],
      })),
    }).toStrictEqual(original);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(original)),
    );
    expect(await read({ ...args, compact: true, limit: 1 })).toStrictEqual(
      await read({ ...args, limit: 1 }),
    );
  }
  expect(await resultOf({ detail: "complete" })).toStrictEqual(before);
});

it("restores filtered full records with their exact payloads and optional provenance", async () => {
  const filters = { operation: "trace_feature" };
  const analysisProfile = createAnalysisProfile(GHIDRA, { mode: "offline" });
  const records = Array.from({ length: 12 }, (_, index) =>
    parseEvidence({
      ...createEvidence(TARGET, GHIDRA, {
        ...filters,
        analysisProfile,
        parameters: { index },
        result: { group: index, label: "入口" },
        rawResult: [index],
        locations: [{ kind: "file-offset", offset: index }],
        evidenceLinks: [leaf.evidence_id, source.evidence_id],
      }),
      ...(index % 2
        ? {
            caller_input_path: `./input-${index}`,
            caller_input_paths: { auxiliary: ["a", "a"] },
            provider_selection: {
              selection_source: "request",
              candidates: [
                {
                  provider: GHIDRA,
                  selected: true,
                  availability: "available",
                  target_support: "supported",
                  rejection_codes: [],
                },
              ],
            },
          }
        : {}),
    }),
  );
  const { resultOf } = await connect({ records: [leaf, ...records] });
  const args = { detail: "records", filters, offset: 1, limit: 10 };
  const plain = evidenceRecordSelectionSchema.parse(await resultOf(args));
  const compact = await resultOf({ ...args, compact: true });
  const { groups, ...page } =
    compactEvidenceRecordSelectionSchema.parse(compact);
  expect(groups).toHaveLength(2);
  expect({
    ...page,
    kind: plain.kind,
    records: page.records.map(({ group, ...row }) =>
      parseEvidence({ ...groups[group], ...row }),
    ),
  }).toStrictEqual(plain);
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(plain)),
  );
  expect(
    compactEvidenceRecordSelectionSchema.safeParse({
      ...page,
      groups: groups.slice(1),
    }).success,
  ).toBe(false);
  for (const limit of [1, 10]) {
    const options = {
      ...args,
      limit,
      offset: limit === 1 ? 0 : records.length,
    };
    expect(await resultOf({ ...options, compact: true })).toStrictEqual(
      await resultOf(options),
    );
  }
  expect(await resultOf(args)).toStrictEqual(plain);
});

it("keeps the original shape when groups would enlarge a page", async () => {
  const targets = Array.from({ length: 16 }, (_, n) => record(`target_${n}`));
  const { links, summary } = await connect({
    records: [
      record(
        "first",
        targets.map(({ evidence_id }) => evidence_id),
      ),
      record("second", [targets[0]!.evidence_id]),
    ],
  });
  expect(await summary({ compact: true })).toStrictEqual(await summary({}));
  expect(await links({ compact: true })).toStrictEqual(await links({}));
  expect(await links({ compact: true, link_status: "retained" })).toStrictEqual(
    await links({ link_status: "retained" }),
  );
});

it("counts a repeated link once in every delivery", async () => {
  const repeated = record("trace_feature", [
    source.evidence_id,
    source.evidence_id,
  ]);
  const { links, summary } = await connect({ records: [repeated] });
  expect(await summary()).toMatchObject({
    direct_links: 1,
    missing_direct_links: 1,
  });
  const inspected = await links();
  expect(inspected.links).toEqual({ total: 1, retained: 0, missing: 1 });
  expect(inspected.rows).toHaveLength(1);
});

it("pages selected link rows in a stable order without skips or duplicates", async () => {
  const { links } = await connect();
  const everything = await links({ link_status: "all" });
  expect(everything).toMatchObject({
    link_status: "all",
    links: { total: 3, retained: 2, missing: 1 },
    matching_links: 3,
    next_offset: null,
  });
  const key = ({
    evidence_id: id,
    linked_evidence_id: link,
  }: (typeof everything.rows)[number]) => `${id}>${link}`;
  const order = everything.rows.map(key);
  expect(order).toEqual(
    [...order].sort((left, right) => (left < right ? -1 : 1)),
  );

  const paged: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page: z.output<typeof evidenceLinkInspectionSchema> = await links({
      link_status: "all",
      offset,
      limit: 1,
    });
    expect(page.rows).toHaveLength(1);
    expect(page.links.total).toBe(3);
    paged.push(...page.rows.map(key));
    offset = page.next_offset;
  }
  expect(paged).toEqual(order);

  const retainedOnly = await links({ link_status: "retained" });
  expect(retainedOnly.matching_links).toBe(2);
  expect(retainedOnly.rows.every(({ status }) => status === "retained")).toBe(
    true,
  );
  expect(await links({ link_status: "all", offset: 9 })).toMatchObject({
    matching_links: 3,
    next_offset: null,
    rows: [],
  });
});

const linkedCallPathFixture = (evidenceLinks: readonly string[]) => {
  const dossier = FUNCTION_COMPARISON_EXAMPLE.left;
  const linked = createEvidence(
    {
      path: fileSubjectDisplay(dossier.subject).local_path,
      sha256: fileIdentity(dossier.subject).sha256,
      format: fileIdentity(dossier.subject).format,
    },
    dossier.provider,
    {
      operation: dossier.operation,
      parameters: dossier.parameters,
      result: dossier.normalized_result,
      confidence: dossier.confidence,
      authority: dossier.authority,
      evidenceLinks,
    },
  );
  const procedure = z
    .looseObject({ procedure: z.looseObject({ address: z.string() }) })
    .parse(dossier.normalized_result).procedure.address;
  return {
    linked,
    request: {
      name: "build_call_path",
      arguments: {
        start: { address: procedure },
        goal: { address: procedure },
        functions: [
          { kind: "retained-evidence", evidence_id: linked.evidence_id },
        ],
      },
    },
  };
};

it("stops resolving derived Evidence links when the MCP caller cancels", async () => {
  const leaf = record("get_project_health");
  const dependencies = [leaf];
  for (let i = 0; i < 384; i++)
    dependencies.push(
      record("get_project_health", [dependencies.at(-1)!.evidence_id]),
    );
  const firstDependency = dependencies.at(-1)!;
  const { linked, request } = linkedCallPathFixture([
    firstDependency.evidence_id,
  ]);
  const session = createTestBinarySession(() => {
    throw new Error("Retained call paths must not open a provider");
  });
  for (const evidence of [...dependencies, linked])
    expect(session.recordEvidence(evidence).ok).toBe(true);
  const controller = new AbortController();
  const reason = new Error("stop collecting retained source links");
  const lookup = session.evidenceForAnalysis.bind(session);
  const calls = vi
    .spyOn(session, "evidenceForAnalysis")
    .mockImplementation((id) => {
      const evidence = lookup(id);
      if (id === firstDependency.evidence_id && !controller.signal.aborted)
        setImmediate(() => controller.abort(reason));
      return evidence;
    });
  const { client } = await createApplicationMcpHarness({ session });
  const observed = observeToolCall(request.name, { kind: "none" });
  const lookedUp = (id: string) =>
    calls.mock.calls.some(([found]) => found === id);
  try {
    await expect(
      client.callTool(request, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    const waiting = new Promise<never>(() => undefined);
    await observed.cancelled(waiting, request.name);
    await observed.settled(waiting, request.name);
    expect(lookedUp(firstDependency.evidence_id)).toBe(true);
    expect(lookedUp(leaf.evidence_id)).toBe(false);
    expect(observed.replies).toEqual([]);
    expect(session.evidenceInspectionRecords().records).toHaveLength(
      dependencies.length + 1,
    );

    await expect(client.ping()).resolves.toEqual({});
    calls.mockClear();
    const retried = structuredEvidence(await client.callTool(request));
    expect(lookedUp(leaf.evidence_id)).toBe(true);
    expect(retried.evidence_links).toEqual(
      [...dependencies, linked].map(({ evidence_id }) => evidence_id).sort(),
    );
    expect(session.evidenceForAnalysis(retried.evidence_id)).toEqual(retried);
  } finally {
    observed.restore();
    calls.mockRestore();
  }
});

it("returns cancellation before creating derived Evidence after the final link", async () => {
  const leaf = record("get_project_health");
  const { linked, request } = linkedCallPathFixture([leaf.evidence_id]);
  const records = new Map(
    [linked, leaf].map((evidence) => [evidence.evidence_id, evidence]),
  );
  const controller = new AbortController();
  const result = await buildCallPathEvidence(
    request.arguments,
    {
      evidenceForAnalysis: (id) => {
        if (id === leaf.evidence_id) queueMicrotask(() => controller.abort());
        return records.get(id);
      },
    },
    controller.signal,
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", operation: request.name },
  });
});

it("reports the source a composed workflow refuses, and clears it on import", async () => {
  const health = record("get_project_health");
  const { linked, request } = linkedCallPathFixture([health.evidence_id]);
  const { client, links, summary } = await connect({ records: [linked] });
  const walk = { traversal: "retained-closure" };
  expect(await links(walk)).toMatchObject({
    retained_closure: "incomplete",
    rows: [
      {
        evidence_id: linked.evidence_id,
        linked_evidence_id: health.evidence_id,
      },
    ],
  });
  expect(await summary()).toMatchObject({ missing_direct_links: 1 });

  const callPath = () => client.callTool(request);
  expect(JSON.stringify(parseMcpToolError(await callPath()))).toContain(
    health.evidence_id,
  );

  const root = await createTestTempDirectory("rea-evidence-links-");
  const bundlePath = join(root, "source.json");
  await writeFile(bundlePath, JSON.stringify(createEvidenceBundle([health])));
  const imported = await client.callTool({
    name: "import_evidence_bundle",
    arguments: { path: bundlePath },
  });
  expect(imported.isError, JSON.stringify(imported)).not.toBe(true);

  expect(await links(walk)).toMatchObject({
    examined_records: 2,
    links: { total: 1, retained: 1, missing: 0 },
    retained_closure: "complete",
    rows: [],
  });
  expect(await summary()).toMatchObject({ missing_direct_links: 0 });
  const proceeded = await callPath();
  expect(proceeded.isError, JSON.stringify(proceeded)).not.toBe(true);
  expect(parseEvidence(proceeded.structuredContent).evidence_links).toContain(
    linked.evidence_id,
  );
});

it.each(["off", "compact"] as const)(
  "finds direct referrers without changing source selection or closure (%s)",
  async (profile) => {
    const second = record("find_strings", [leaf.evidence_id, leaf.evidence_id]);
    const indirect = record("trace_impact", [top.evidence_id]);
    const records = [...PARTIAL, second, indirect];
    const { links, session } = await connect({ profile, records });
    const target = { linked_evidence_id: leaf.evidence_id };
    const rows = [top, second]
      .sort((left, right) => (left.evidence_id < right.evidence_id ? -1 : 1))
      .map(({ evidence_id }) => ({
        evidence_id,
        linked_evidence_id: leaf.evidence_id,
        status: "retained",
      }));
    expect(await links(target)).toMatchObject({
      ...target,
      traversal: "direct",
      link_status: "all",
      matching_records: records.length,
      examined_records: records.length,
      links: { total: 2, retained: 2, missing: 0 },
      retained_closure: null,
      matching_links: 2,
      next_offset: null,
      rows,
    });
    const first = await links({ ...target, limit: 1 });
    expect(first.rows).toEqual(rows.slice(0, 1));
    expect(first.next_offset).toBe(1);
    const last = await links({ ...target, limit: 1, offset: 1 });
    expect(last.rows).toEqual(rows.slice(1));
    expect(last.next_offset).toBeNull();
    expect(last.links).toEqual(first.links);

    expect(await links({ ...target, ...exactly(top) })).toMatchObject({
      matching_records: 1,
      examined_records: 1,
      rows: [expect.objectContaining({ evidence_id: top.evidence_id })],
    });
    expect(await links({ ...target, ...exactly(leaf) })).toMatchObject({
      matching_records: 1,
      links: { total: 0 },
      rows: [],
    });
    expect(await links({ ...target, link_status: "missing" })).toMatchObject({
      links: { total: 2, retained: 2, missing: 0 },
      matching_links: 0,
      rows: [],
    });
    expect(
      await links({ linked_evidence_id: source.evidence_id }),
    ).toMatchObject({
      links: { total: 1, retained: 0, missing: 1 },
      rows: expectedMissingSourceRows(),
    });
    expect(
      await links({ linked_evidence_id: unrelated.evidence_id }),
    ).toMatchObject({ matching_links: 0, rows: [] });

    expect(
      await links({
        ...target,
        ...exactly(top),
        traversal: "retained-closure",
      }),
    ).toMatchObject({
      matching_records: 1,
      examined_records: 3,
      links: { total: 1, retained: 1, missing: 0 },
      retained_closure: "incomplete",
      rows: [expect.objectContaining({ evidence_id: top.evidence_id })],
    });
    expect(session.exportEvidenceBundle()).toEqual(
      createEvidenceBundle(records),
    );
  },
);

it("updates referrer membership after atomic import and leaves no rows after reset", async () => {
  const { client, links } = await connect({ records: [middle] });
  const target = { linked_evidence_id: source.evidence_id };
  expect(await links(target)).toMatchObject({
    links: { total: 1, retained: 0, missing: 1 },
    rows: [expect.objectContaining({ status: "missing" })],
  });
  const root = await createTestTempDirectory("rea-evidence-referrers-");
  const path = join(root, "sources.json");
  const relocated = createEvidence(
    { ...TARGET, path: "/moved/a.macho" },
    GHIDRA,
    {
      operation: middle.operation,
      parameters: middle.parameters,
      result: middle.normalized_result,
      evidenceLinks: middle.evidence_links,
    },
  );
  expect(relocated.evidence_id).toBe(middle.evidence_id);
  for (const retained of [middle, middle, relocated]) {
    await writeFile(
      path,
      JSON.stringify(createEvidenceBundle([source, retained])),
    );
    const imported = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path },
    });
    expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
    expect(await links(target)).toMatchObject({
      total_retained_records: 2,
      links: { total: 1, retained: 1, missing: 0 },
      rows: [expect.objectContaining({ status: "retained" })],
    });
  }
  const reset = await client.callTool({
    name: "reset_investigation",
    arguments: {},
  });
  expect(reset.isError, JSON.stringify(reset)).not.toBe(true);
  expect(await links(target)).toMatchObject({
    total_retained_records: 0,
    matching_records: 0,
    links: { total: 0, retained: 0, missing: 0 },
    rows: [],
  });
});

it("refuses incompatible delivery options and names a smaller page", async () => {
  const { reply } = await connect();
  for (const [detail, field, value, expected] of [
    [
      "complete",
      "compact",
      true,
      "detail: summary or detail: records or detail: links",
    ],
    ["summary", "traversal", "direct", "detail: links"],
    ["records", "link_status", "all", "detail: links"],
    ["complete", "traversal", "retained-closure", "detail: links"],
    ["summary", "linked_evidence_id", source.evidence_id, "detail: links"],
    ["records", "linked_evidence_id", source.evidence_id, "detail: links"],
    ["complete", "linked_evidence_id", source.evidence_id, "detail: links"],
    [
      "complete",
      "offset",
      1,
      "detail: summary or detail: records or detail: links",
    ],
    [
      "complete",
      "limit",
      1,
      "detail: summary or detail: records or detail: links",
    ],
  ] as const)
    expect(
      parseMcpToolError(await reply({ detail, [field]: value })).error,
    ).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          expect.objectContaining({
            path: [field],
            reason: "invalid_value",
            expected,
          }),
        ],
      },
    });
  expect(
    parseMcpToolError(
      await reply({ detail: "complete", filters: exactly(top).filters }),
    ).error,
  ).toMatchObject({ code: "invalid_request" });

  const many = Array.from(
    { length: 64_000 },
    (_, index) => `ev_${index.toString(16).padStart(64, "0")}`,
  );
  const crowded = await connect({
    records: [record("trace_feature", many)],
    maximumResponseBytes: 10 * 1024 * 1024,
  });
  const large = await crowded.reply({ detail: "links", limit: 64_000 });
  expect(parseMcpToolError(large).error).toMatchObject({
    code: "resource_constraint",
    remediation: {
      action: expect.stringContaining(MCP_TRANSPORT_EVIDENCE_LINKS),
    },
  });
  expect(
    evidenceLinkInspectionSchema.parse(
      z
        .object({ result: z.unknown() })
        .parse(
          (await crowded.reply({ detail: "links", limit: 2 }))
            .structuredContent,
        ).result,
    ),
  ).toMatchObject({
    links: { total: 64_000, missing: 64_000 },
    next_offset: 2,
  });
});

it("refreshes paged summary link totals when a missing record is retained", async () => {
  const { client, session, summary } = await connect();
  const partial = session.evidenceInspectionRecords();
  const roster = vi.spyOn(session, "evidenceInspectionRecordsSteps");
  const membership = vi.spyOn(session, "hasEvidence");
  try {
    const first = await summary({ offset: 0, limit: 1 });
    expect(membership).toHaveBeenCalledWith(source.evidence_id);
    membership.mockClear();
    const second = await summary({ offset: 1, limit: 1 });
    expect(membership).not.toHaveBeenCalled();
    expect(second.records).not.toEqual(first.records);
    expect(first).toMatchObject({
      total_retained_records: 4,
      direct_links: 3,
      missing_direct_links: 1,
    });
    expect(second).toMatchObject({
      total_retained_records: 4,
      direct_links: 3,
      missing_direct_links: 1,
    });
    expect(session.recordEvidence(source).ok).toBe(true);
    const resolved = await summary({ offset: 1, limit: 1 });
    expect(resolved).toMatchObject({
      total_retained_records: 5,
      direct_links: 3,
      missing_direct_links: 0,
    });
    roster.mockImplementationOnce(function* () {
      yield;
      return partial;
    });
    expect(await summary({ offset: 0, limit: 1 })).toMatchObject(first);
    expect(await summary({ offset: 1, limit: 1 })).toEqual(resolved);
  } finally {
    roster.mockRestore();
    membership.mockRestore();
    await client.close();
  }
});
